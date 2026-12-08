/**
 * The sink capture: the meeting as the bot's PulseAudio record_sink HEARS it, read by one ffmpeg in
 * Node, whichever internal path the meeting page played it through (a Teams renderer worklet, a
 * WebRTC track, a Meet per-speaker element). The page-side taps each picked one of those paths and
 * Teams switches between them mid-call; the sink sits after all of them.
 *
 * Driven through startSinkCapture against a fake ffmpeg process and a manual clock, so the chunk
 * cadence, the final flush and the failure verdicts are checked without PulseAudio. The real
 * ffmpeg + PulseAudio path is proven on a live bot.
 *
 * Run: npx tsx src/sink-capture.test.ts
 */

import { startSinkCapture, type SinkProcess } from './sink-capture';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${e}, got ${a})`); failed++; }
}

/** A stand-in ffmpeg: the test pushes bytes on its two outputs and decides when it exits. */
function fakeProcess() {
  let onRecording: (b: Uint8Array) => void = () => {};
  let onPcm: (b: Uint8Array) => void = () => {};
  let onExit: (code: number | null) => void = () => {};
  let stopped = false;
  const proc: SinkProcess = {
    onRecording: (cb) => { onRecording = cb; },
    onPcm: (cb) => { onPcm = cb; },
    onExit: (cb) => { onExit = cb; },
    stop: async () => { stopped = true; onExit(0); },
  };
  return {
    proc,
    recording: (...bytes: number[]) => onRecording(new Uint8Array(bytes)),
    pcm: (samples: number[]) => onPcm(new Uint8Array(new Int16Array(samples).buffer)),
    pcmRaw: (bytes: Uint8Array) => onPcm(bytes),
    exit: (code: number | null) => onExit(code),
    get stopped() { return stopped; },
  };
}

/** A clock the test advances by hand; `every` fires its callbacks on each whole interval passed. */
function manualClock(startMs = 1_000_000) {
  let now = startMs;
  const timers: { ms: number; next: number; fn: () => void; live: boolean }[] = [];
  return {
    now: () => now,
    every: (ms: number, fn: () => void) => {
      const t = { ms, next: now + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.next <= end).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        now = due.next;
        due.next += due.ms;
        due.fn();
      }
      now = end;
    },
  };
}

async function recordingArrivesPerTimeslice() {
  const ff = fakeProcess();
  const clock = manualClock();
  const chunks: { seq: number; isFinal: boolean; bytes: number[] }[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc,
    timesliceMs: 15_000,
    clock,
    onChunk: (seq, isFinal, bytes) => chunks.push({ seq, isFinal, bytes: Array.from(bytes) }),
  });

  ff.recording(1, 2);
  ff.recording(3);
  clock.advance(15_000);
  ff.recording(4, 5);
  clock.advance(15_000);
  ff.recording(6);
  await capture.stop();

  check('each timeslice delivers what ffmpeg wrote in it, in order, and stop delivers the rest as final',
    chunks,
    [
      { seq: 0, isFinal: false, bytes: [1, 2, 3] },
      { seq: 1, isFinal: false, bytes: [4, 5] },
      { seq: 2, isFinal: true, bytes: [6] },
    ]);
  check('stop ends the ffmpeg process', ff.stopped, true);
}

async function pcmReachesLiveConsumers() {
  const ff = fakeProcess();
  const clock = manualClock(5_000);
  const frames: number[][] = [];
  const started: number[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc,
    timesliceMs: 15_000,
    clock,
    onChunk: () => {},
    onPcm: (pcm) => frames.push(Array.from(pcm)),
    onStarted: (tMs) => started.push(tMs),
  });

  clock.advance(700);
  ff.pcm([16384, -32768]);
  clock.advance(100);
  ff.pcm([0]);
  await capture.stop();

  check('s16le samples arrive as floats in [-1, 1]', frames, [[0.5, -1], [0]]);
  check('the recording starts when the first audio arrives, once', started, [5_700]);
}

async function pcmSplitMidSample() {
  const ff = fakeProcess();
  const frames: number[][] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc, timesliceMs: 15_000, clock: manualClock(), onChunk: () => {},
    onPcm: (pcm) => frames.push(Array.from(pcm)),
  });
  // 16384 and -32768 as s16le are 00 40 | 00 80. A pipe read can end between a sample's two bytes,
  // and Node hands out reads at any byte offset of its pool, odd ones included.
  const raw = new Uint8Array([0xff, 0x00, 0x40, 0x00, 0x80]);
  ff.pcmRaw(raw.subarray(1, 2));
  ff.pcmRaw(raw.subarray(2, 5));
  await capture.stop();
  check('a sample split across two reads, at an odd offset, decodes once and whole', frames, [[], [0.5, -1]]);
}

async function ffmpegDyingRestartsIntoTheSameRecording() {
  const first = fakeProcess(), second = fakeProcess();
  const spawned = [first, second];
  let spawns = 0;
  const clock = manualClock();
  const restarts: string[] = [];
  const failures: string[] = [];
  const chunks: { seq: number; isFinal: boolean; bytes: number[] }[] = [];
  const capture = startSinkCapture({
    spawn: () => spawned[spawns++].proc, timesliceMs: 15_000, clock,
    onChunk: (seq, isFinal, bytes) => chunks.push({ seq, isFinal, bytes: Array.from(bytes) }),
    onRestart: (reason) => restarts.push(reason),
    onFailed: (reason) => failures.push(reason),
  });
  first.recording(7);
  first.exit(1);
  second.recording(8);
  clock.advance(15_000);
  second.recording(9);
  await capture.stop();
  check('ffmpeg exiting on its own is restarted once, with the reason', [spawns, restarts], [2, ['ffmpeg exited with code 1']]);
  check('a restart is not a failure', failures, []);
  check('both processes feed one recording, numbering carried on', chunks,
    [{ seq: 0, isFinal: false, bytes: [7, 8] }, { seq: 1, isFinal: true, bytes: [9] }]);
  check('stop ends the process running at the time', second.stopped, true);
}

async function ffmpegDyingOverAndOverGivesUp() {
  const procs = [fakeProcess(), fakeProcess(), fakeProcess(), fakeProcess()];
  let spawns = 0;
  const clock = manualClock();
  const failures: string[] = [];
  const chunks: { seq: number; isFinal: boolean }[] = [];
  const capture = startSinkCapture({
    spawn: () => procs[spawns++].proc, timesliceMs: 15_000, clock,
    onChunk: (seq, isFinal) => chunks.push({ seq, isFinal }),
    onFailed: (reason) => failures.push(reason),
  });
  procs[0].exit(1); clock.advance(1_000);
  procs[1].exit(1); clock.advance(1_000);
  procs[2].exit(1); clock.advance(1_000);
  check('three deaths inside a minute give up: one failure, no fourth ffmpeg', [spawns, failures.length], [3, 1]);
  check('giving up closes the recording at once', chunks, [{ seq: 0, isFinal: true }]);
  await capture.stop();
  check('a stop after giving up delivers nothing more', chunks.length, 1);
}

async function stoppingIsNotAFailure() {
  const ff = fakeProcess();
  const failures: string[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc, timesliceMs: 15_000, clock: manualClock(), onChunk: () => {},
    onFailed: (reason) => failures.push(reason),
  });
  await capture.stop();
  check('ffmpeg exiting because the bot stopped it is not a failure', failures, []);
}

async function chromiumNotPlayingAbandonsWithoutAChunk() {
  const ff = fakeProcess();
  const clock = manualClock();
  const failures: string[] = [];
  const chunks: number[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc, timesliceMs: 15_000, clock, healthCheckAfterMs: 10_000,
    chromiumPlaying: async () => false,
    onChunk: (seq) => chunks.push(seq),
    onFailed: (reason) => failures.push(reason),
  });
  ff.recording(1, 2);
  clock.advance(10_000);
  await new Promise((r) => setImmediate(r));
  check('Chromium not playing into record_sink is a failure', failures, ['Chromium is not playing into record_sink']);
  check('and ffmpeg is stopped', ff.stopped, true);
  clock.advance(60_000);
  await capture.stop();
  check('no chunk at all is sent, so the page recorder owns the recording from seq 0', chunks, []);
}

async function chromiumPlayingCarriesOn() {
  const ff = fakeProcess();
  const clock = manualClock();
  const failures: string[] = [];
  const chunks: number[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc, timesliceMs: 15_000, clock, healthCheckAfterMs: 10_000,
    chromiumPlaying: async () => true,
    onChunk: (seq) => chunks.push(seq),
    onFailed: (reason) => failures.push(reason),
  });
  clock.advance(10_000);
  await new Promise((r) => setImmediate(r));
  clock.advance(5_000);
  await capture.stop();
  check('a healthy sink carries on', [failures, chunks], [[], [0, 1]]);
}

async function noChunkBeforeTheVerdict() {
  const ff = fakeProcess();
  const clock = manualClock();
  let answer: (playing: boolean) => void = () => {};
  const chunks: { seq: number; bytes: number[] }[] = [];
  const capture = startSinkCapture({
    spawn: () => ff.proc, timesliceMs: 15_000, clock, healthCheckAfterMs: 10_000,
    chromiumPlaying: () => new Promise((r) => { answer = r; }),
    onChunk: (seq, _f, bytes) => chunks.push({ seq, bytes: Array.from(bytes) }),
  });
  ff.recording(1);
  clock.advance(20_000);
  check('a slow probe holds the first chunk back', chunks, []);
  answer(true);
  await new Promise((r) => setImmediate(r));
  ff.recording(2);
  clock.advance(10_000);
  await capture.stop();
  check('once healthy, the held audio goes out as seq 0', chunks, [{ seq: 0, bytes: [1, 2] }, { seq: 1, bytes: [] }]);
}

async function givingUpBeforeTheVerdictSendsNothing() {
  const procs = [fakeProcess(), fakeProcess(), fakeProcess()];
  let spawns = 0;
  const clock = manualClock();
  const failures: string[] = [];
  const chunks: number[] = [];
  const capture = startSinkCapture({
    spawn: () => procs[spawns++].proc, timesliceMs: 15_000, clock, healthCheckAfterMs: 10_000,
    chromiumPlaying: () => new Promise(() => { /* never answers */ }),
    onChunk: (seq) => chunks.push(seq),
    onFailed: (reason) => failures.push(reason),
  });
  procs[0].recording(1);
  procs[0].exit(1); procs[1].exit(1); procs[2].exit(1);
  await capture.stop();
  check('ffmpeg that cannot run before the health verdict (no record_sink) fails once and sends no chunk, so the page takes the recording',
    [failures.length, chunks], [1, []]);
}

async function main() {
  await recordingArrivesPerTimeslice();
  await pcmReachesLiveConsumers();
  await pcmSplitMidSample();
  await ffmpegDyingRestartsIntoTheSameRecording();
  await ffmpegDyingOverAndOverGivesUp();
  await stoppingIsNotAFailure();
  await chromiumNotPlayingAbandonsWithoutAChunk();
  await chromiumPlayingCarriesOn();
  await noChunkBeforeTheVerdict();
  await givingUpBeforeTheVerdictSendsNothing();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

void main();
