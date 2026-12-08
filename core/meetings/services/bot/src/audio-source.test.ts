/**
 * Which capture hears the meeting. BOT_AUDIO_SOURCE=sink makes the PulseAudio sink the source of the
 * recording and of the live consumers (presence on every platform, the mixed transcript lane on
 * Teams and Zoom); the page capture is the fallback when the sink cannot start. Google Meet keeps
 * its per-speaker page lane for the transcript either way: the sink is one mix and would lose who
 * said what.
 *
 * Driven through startMeetingAudio with a fake sink and fake page hooks: who records, who feeds the
 * live consumers, and what a failure switches.
 *
 * Run: npx tsx src/audio-source.test.ts
 */

import { audioSourceFrom, startMeetingAudio, type SinkHandlers } from './audio-source';
import { createRemoteAudioActivityTap } from './aloneness';
import { makeRemoteAudioEnergyTap } from './capture-bridge';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${e}, got ${a})`); failed++; }
}

function harness(platform: string) {
  const events: string[] = [];
  let sink: SinkHandlers | null = null;
  const deps = {
    platform,
    startSink: (h: SinkHandlers) => { sink = h; events.push('sink started'); return { stop: async () => { events.push('sink stopped'); } }; },
    startPageRecording: async () => { events.push('page recorder started'); return async () => { events.push('page recorder stopped'); }; },
    setPageMixMuted: async (muted: boolean) => { events.push(muted ? 'page mix muted' : 'page mix live'); },
    recordChunk: (seq: number, isFinal: boolean, format: string) => { events.push(`chunk ${seq}${isFinal ? ' final' : ''} ${format}`); },
    onRecordingStarted: (tMs: number) => { events.push(`recording t0 ${tMs}`); },
    observeRemoteAudio: () => { events.push('presence frame'); },
    feedMixedAudio: () => { events.push('transcript frame'); },
    remoteAudioReady: () => { events.push('presence ready'); },
    log: () => {},
  };
  return { deps, events, sink: () => sink! };
}

async function healthySinkOwnsTheAudio() {
  const h = harness('teams');
  const stop = await startMeetingAudio('sink', h.deps);
  h.sink().onStarted(42);
  h.sink().onChunk(0, false, new Uint8Array([1]));
  h.sink().onPcm(new Float32Array([0.1]));
  await stop();
  check('on Teams the sink records as ogg and feeds presence and the transcript lane; the page records nothing',
    h.events,
    ['page mix muted', 'sink started', 'presence ready', 'recording t0 42', 'chunk 0 ogg', 'presence frame', 'transcript frame', 'sink stopped']);
}

async function meetKeepsItsPerSpeakerTranscript() {
  const h = harness('google_meet');
  const stop = await startMeetingAudio('sink', h.deps);
  h.sink().onPcm(new Float32Array([0.1]));
  await stop();
  check('on Google Meet the sink feeds presence but not the transcript lane',
    h.events.filter((e) => e.endsWith('frame')), ['presence frame']);
}

async function sinkFailingAtStartFallsBackToThePage() {
  const h = harness('teams');
  const stop = await startMeetingAudio('sink', h.deps);
  h.sink().onStarted(42);
  h.sink().onFailed('Chromium is not playing into record_sink');
  await new Promise((r) => setImmediate(r));
  await stop();
  check('a sink that fails before sending a chunk leaves the recording start to the page recorder, which keeps the first one it is given',
    h.events.filter((e) => e.startsWith('recording t0')), []);
  check('a sink that fails before sending a chunk hands the recording and the live mix to the page',
    h.events,
    ['page mix muted', 'sink started', 'presence ready', 'page mix live', 'page recorder started', 'sink stopped', 'page recorder stopped']);
}

async function sinkGivingUpMidCallKeepsPresenceAlive() {
  const h = harness('teams');
  const stop = await startMeetingAudio('sink', h.deps);
  h.sink().onChunk(0, false, new Uint8Array([1]));
  h.sink().onChunk(1, true, new Uint8Array([2]));
  h.sink().onFailed('ffmpeg exited with code 1, 3 times in 60 s');
  await new Promise((r) => setImmediate(r));
  await stop();
  check('a sink that gives up mid-call unmutes the page mix but starts no second recording',
    h.events.filter((e) => e.startsWith('page')), ['page mix muted', 'page mix live']);
}

async function pageSourceIsTodaysCapture() {
  const h = harness('teams');
  const stop = await startMeetingAudio('page', h.deps);
  await stop();
  check('BOT_AUDIO_SOURCE unset records on the page and never touches the sink or the mix',
    h.events, ['page recorder started', 'page recorder stopped']);
}

async function sinkSpeechIsPresence() {
  let t = 1_000;
  const activity = createRemoteAudioActivityTap({ now: () => t });
  const h = harness('teams');
  const stop = await startMeetingAudio('sink', {
    ...h.deps,
    observeRemoteAudio: makeRemoteAudioEnergyTap(activity),
    remoteAudioReady: () => activity.ready(),
  });
  t = 61_000;
  h.sink().onPcm(new Float32Array(1600).fill(0));
  const afterSilence = activity.snapshot().lastHeardAt;
  t = 62_000;
  h.sink().onPcm(new Float32Array(1600).map((_, i) => 0.2 * Math.sin(i / 3)));
  const afterSpeech = activity.snapshot();
  await stop();
  check('digital silence from the sink is not presence', afterSilence, undefined);
  check('speech from the sink resets the silence window and counts as heard for call-lost',
    [afterSpeech.lastRemoteAudioAt, afterSpeech.lastHeardAt], [62_000, 62_000]);
}

async function nearSilenceIsDroppedLikeThePageMix() {
  const h = harness('teams');
  const stop = await startMeetingAudio('sink', h.deps);
  h.sink().onPcm(new Float32Array([0.004, -0.004, 0.003]));
  h.sink().onPcm(new Float32Array([0.004, 0.02]));
  await stop();
  check('a frame whose peak stays at the page mix\'s 0.005 gate is neither presence nor transcript (comfort noise keeps no bot seated)',
    h.events.filter((e) => e.endsWith('frame')), ['presence frame', 'transcript frame']);
}

async function main() {
  check('BOT_AUDIO_SOURCE=sink selects the sink', audioSourceFrom({ BOT_AUDIO_SOURCE: 'sink' }), 'sink');
  check('anything else keeps the page capture', [audioSourceFrom({}), audioSourceFrom({ BOT_AUDIO_SOURCE: 'pulse' })], ['page', 'page']);
  await healthySinkOwnsTheAudio();
  await meetKeepsItsPerSpeakerTranscript();
  await sinkFailingAtStartFallsBackToThePage();
  await sinkGivingUpMidCallKeepsPresenceAlive();
  await pageSourceIsTodaysCapture();
  await sinkSpeechIsPresence();
  await nearSilenceIsDroppedLikeThePageMix();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

void main();
