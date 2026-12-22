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

export interface AcsCaptureOptions {
  page: () => CallPage | undefined;
  recordingKey: string;
  timesliceMs: number;
  log: Log;
  now: () => number;
}

export interface AcsCapture {
  start(sinks: CaptureSinks): Promise<void>;
  stop(): Promise<void>;
  /** Feed one page event. */
  observe(event: PageEvent): void;
}

export function createAcsCapture({ page, recordingKey, timesliceMs, log, now }: AcsCaptureOptions): AcsCapture {
  let sinks: CaptureSinks | undefined;
  let participants: PageParticipant[] = [];
  let speaking = new Set<string>();
  let refresh: ReturnType<typeof setInterval> | undefined;
  let stopping: Promise<void> | undefined;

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

  return {
    observe(event) {
      if (event.type === 'roster') {
        participants = event.participants;
        applyRoster(event.at);
      } else if (event.type === 'level') {
        if (event.peak > AUDIBLE_PEAK) sinks?.remoteAudio.observeRemoteEnergy(event.peak);
      } else if (event.type === 'recording-started') {
        sinks?.speakerTimeline.markRecordingStart(event.at);
        sinks?.presence.markRecordingStart(event.at);
      } else if (event.type === 'chunk') {
        sinks?.recording?.chunk(recordingKey, event.seq, event.isFinal, /wav/i.test(event.mimeType) ? 'wav' : 'webm', new Uint8Array(Buffer.from(event.base64, 'base64')));
      }
    },
    async start(given) {
      if (sinks || stopping) return;
      sinks = given;
      applyRoster(now());
      refresh = setInterval(() => { for (const name of speaking) sinks?.speakerTimeline.record(name, now()); }, SPEAKING_REFRESH_MS);
      try {
        const current = page();
        if (!current) throw new Error('not in a call');
        const result = await current.run('startCapture', given.recording ? { timesliceMs } : {});
        if (!result.ok) throw new Error(result.message);
        given.remoteAudio.ready();
      } catch (e) {
        log('capture_failed', { reason: String((e as Error)?.message ?? e).slice(0, 200) });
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
