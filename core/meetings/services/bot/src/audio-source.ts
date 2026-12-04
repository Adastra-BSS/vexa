/**
 * Which capture hears the meeting: the PulseAudio sink (sink-capture.ts) or the page.
 *
 * BOT_AUDIO_SOURCE is a deployment property like RECORD_VIDEO, so an operator can switch a stack
 * back to the page capture without a build. With the sink selected, it is the source of the
 * recording and of the live consumers; the page capture is the fallback when the sink cannot start.
 */

import type { SinkCapture } from './sink-capture.js';

export type AudioSource = 'sink' | 'page';

export function audioSourceFrom(env: NodeJS.ProcessEnv = process.env): AudioSource {
  return env.BOT_AUDIO_SOURCE?.trim().toLowerCase() === 'sink' ? 'sink' : 'page';
}

export interface SinkHandlers {
  onChunk(seq: number, isFinal: boolean, bytes: Uint8Array): void;
  onPcm(pcm: Float32Array): void;
  onStarted(tMs: number): void;
  onRestart(reason: string): void;
  onFailed(reason: string): void;
}

export interface MeetingAudioDeps {
  platform: string;
  startSink: (handlers: SinkHandlers) => SinkCapture;
  /** The page recorder (record-chunker); resolves to its stop. */
  startPageRecording: () => Promise<() => Promise<void>>;
  /** Muted, the page mix stops feeding the live consumers; the sink feeds them instead. */
  setPageMixMuted: (muted: boolean) => Promise<void>;
  recordChunk: (seq: number, isFinal: boolean, format: 'ogg', bytes: Uint8Array) => void;
  onRecordingStarted: (tMs: number) => void;
  observeRemoteAudio: (pcm: Float32Array) => void;
  feedMixedAudio: (pcm: Float32Array, tMs: number) => void;
  remoteAudioReady: () => void;
  log: (m: string) => void;
}

/** Google Meet's transcript lane is per speaker on the page; only the mixed-lane platforms take
 *  their transcript audio from the sink. */
const sinkFeedsTranscript = (platform: string): boolean => platform !== 'google_meet';

/** The page mix's gate (mixed-capture-core's silenceThreshold): a frame whose peak stays at or under
 *  it never leaves the page. The presence floor is zero, so without the same gate here a sink that
 *  carries comfort noise would count as someone talking and the silence rule would never fire. */
export const NEAR_SILENCE_PEAK = 0.005;

function peakOf(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
  return peak;
}

export async function startMeetingAudio(source: AudioSource, deps: MeetingAudioDeps): Promise<() => Promise<void>> {
  if (source === 'page') return deps.startPageRecording();

  await deps.setPageMixMuted(true);
  const transcript = sinkFeedsTranscript(deps.platform);
  let chunksSent = false;
  // The speaker timeline keeps the first recording start it is told, so the sink's is told only
  // with its first chunk: a sink abandoned before that must leave the start to the page recorder.
  let firstAudioAt: number | undefined;
  let stopPage: (() => Promise<void>) | null = null;
  let fallback: Promise<void> = Promise.resolve();

  const sink = deps.startSink({
    onChunk: (seq, isFinal, bytes) => {
      if (!chunksSent && firstAudioAt !== undefined) deps.onRecordingStarted(firstAudioAt);
      chunksSent = true;
      deps.recordChunk(seq, isFinal, 'ogg', bytes);
    },
    onPcm: (pcm) => {
      if (peakOf(pcm) <= NEAR_SILENCE_PEAK) return;
      deps.observeRemoteAudio(pcm);
      if (transcript) deps.feedMixedAudio(pcm, Date.now());
    },
    onStarted: (tMs) => { firstAudioAt = tMs; },
    onRestart: (reason) => deps.log(`audio-source: sink capture restarted (${reason})`),
    onFailed: (reason) => {
      // Before any chunk the recording is still unclaimed, so the page recorder takes it whole.
      // After one, the sink has closed it, and a page recording would start a second file for the
      // same meeting: only the live consumers move back to the page.
      deps.log(`audio-source: sink capture failed (${reason}); ${chunksSent ? 'live audio back on the page, recording closed' : 'falling back to the page capture'}`);
      const takeOver = chunksSent ? null : deps.startPageRecording;
      fallback = (async () => {
        await deps.setPageMixMuted(false);
        if (takeOver) stopPage = await takeOver();
      })().catch((e) => deps.log(`audio-source: page fallback failed: ${String(e)}`));
    },
  });
  deps.remoteAudioReady();

  return async () => {
    await sink.stop();
    await fallback;
    if (stopPage) await stopPage();
  };
}
