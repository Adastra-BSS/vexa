/** What the bot takes out of the call: the recording, who spoke when, who was there, and whether anyone
 *  can still be heard. */
import { isBotDisplayName } from '@vexa/teams-capture';
import type { CallPage } from './call-page.js';
import type { CaptureSinks, Log } from './ports.js';
import type { PageEvent, PageParticipant } from './protocol.js';

/** Quieter than this is the line's own noise; the web client's capture draws the same line. */
export const AUDIBLE_PEAK = 0.005;
/** The speaker timeline takes a turn that is not re-asserted for 5 s as finished. */
const SPEAKING_REFRESH_MS = 2_000;
const STOP_TIMEOUT_MS = 5_000;
const START_ATTEMPTS = 3;
const START_RETRY_MS = 5_000;
/** Someone marked as speaking for this long in all, without a sound since: the bot does not hear the call. */
const DEAF_AFTER_MS = 30_000;
/** Reports further apart than this say nothing about the time between them. */
const LEVEL_GAP_MS = 2_000;

export interface AcsCaptureOptions {
  page: () => CallPage | undefined;
  recordingKey: string;
  timesliceMs: number;
  log: Log;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The meeting can no longer be recorded. */
  onLost: (reason: string) => void;
}

export interface AcsCapture {
  start(sinks: CaptureSinks): Promise<void>;
  stop(): Promise<void>;
  /** Feed one page event. */
  observe(event: PageEvent): void;
}

export function createAcsCapture({ page, recordingKey, timesliceMs, log, now, sleep, onLost }: AcsCaptureOptions): AcsCapture {
  let sinks: CaptureSinks | undefined;
  let participants: PageParticipant[] = [];
  let speaking = new Set<string>();
  let refresh: ReturnType<typeof setInterval> | undefined;
  let stopping: Promise<void> | undefined;
  let deafMs = 0;
  let lastLevelAt: number | undefined;

  /** Names, not ids: two people under one name are one voice in the timeline. */
  function speakersAt(at: number, names: Set<string>): void {
    for (const name of speaking) if (!names.has(name)) sinks?.speakerTimeline.record(name, at, true);
    for (const name of names) if (!speaking.has(name)) sinks?.speakerTimeline.record(name, at);
    speaking = names;
  }

  function applyRoster(at: number): void {
    if (!sinks) return;
    const named = participants.filter((p) => p.name);
    const people = named.filter((p) => !isBotDisplayName(p.name));
    sinks.presence.observe(people.map((p) => p.name), at);
    sinks.presence.observeCoverage(named.length, participants.length);
    sinks.remoteAudio.observeRoster({ participants: participants.length, named: named.length, bots: named.length - people.length, selfExcluded: true });
    if (participants.some((p) => p.speaking)) sinks.remoteAudio.observeRemoteSource();
    speakersAt(at, new Set(named.filter((p) => p.speaking).map((p) => p.name)));
  }

  function hear(at: number, peak: number): void {
    const since = lastLevelAt === undefined ? 0 : at - lastLevelAt;
    lastLevelAt = at;
    if (peak > AUDIBLE_PEAK) {
      if (deafMs >= DEAF_AFTER_MS) log('capture_hears_again', {});
      deafMs = 0;
      sinks?.remoteAudio.observeRemoteEnergy(peak);
    } else if (sinks && since <= LEVEL_GAP_MS && participants.some((p) => p.speaking)) {
      const before = deafMs;
      deafMs += since;
      if (before < DEAF_AFTER_MS && deafMs >= DEAF_AFTER_MS) log('capture_deaf', { speaking_ms: deafMs });
    }
  }

  async function startInPage(args: { timesliceMs?: number }): Promise<void> {
    const current = page();
    if (!current) throw new Error('not in a call');
    const result = await current.run('startCapture', args);
    if (!result.ok) throw new Error(result.message);
  }

  return {
    observe(event) {
      if (event.type === 'roster') {
        participants = event.participants;
        applyRoster(event.at);
      } else if (event.type === 'level') {
        hear(event.at, event.peak);
      } else if (event.type === 'recording-started') {
        sinks?.speakerTimeline.markRecordingStart(event.at);
        sinks?.presence.markRecordingStart(event.at);
      } else if (event.type === 'fault') {
        // What was recorded so far is a finished file, and a second one cannot be appended to it.
        if (event.stage === 'recorder' && !stopping) onLost('recorder_stopped');
      } else if (event.type === 'chunk') {
        sinks?.recording?.chunk(recordingKey, event.seq, event.isFinal, /wav/i.test(event.mimeType) ? 'wav' : 'webm', new Uint8Array(Buffer.from(event.base64, 'base64')));
      }
    },
    async start(given) {
      if (sinks || stopping) return;
      sinks = given;
      applyRoster(now());
      refresh = setInterval(() => { for (const name of speaking) sinks?.speakerTimeline.record(name, now()); }, SPEAKING_REFRESH_MS);
      for (let attempt = 1; !stopping && page(); attempt++) {
        try {
          await startInPage(given.recording ? { timesliceMs } : {});
          given.remoteAudio.ready();
          return;
        } catch (e) {
          log('capture_failed', { attempt, reason: String((e as Error)?.message ?? e).slice(0, 200) });
        }
        if (attempt === START_ATTEMPTS) { onLost('capture_failed'); return; }
        await sleep(START_RETRY_MS);
      }
    },
    stop() {
      stopping ??= (async () => {
        clearInterval(refresh);
        if (!sinks) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          page()?.run('stopCapture', {}).catch(() => { /* the page is gone: what it sent is what there is */ }),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); }),
        ]);
        clearTimeout(timer);
        speakersAt(now(), new Set());
        sinks.remoteAudio.unavailable();
      })();
      return stopping;
    },
  };
}
