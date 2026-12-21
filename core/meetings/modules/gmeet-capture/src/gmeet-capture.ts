/**
 * Google Meet per-participant audio capture — THE shared implementation.
 *
 * Pure browser code (no Node, no Playwright). Consumed by BOTH:
 *  - the bot: bundled into browser-utils.global.js; index.ts installs it in-page
 *    and feeds onAudio → __vexaPerSpeakerAudioData (the Playwright bridge).
 *  - the extension: imported by inpage.ts; onAudio → postMessage to the WS.
 *
 * Google Meet renders each participant's audio as a separate <audio>/<video>
 * element whose srcObject is a live MediaStream. This wires each into a
 * dedicated AudioContext → AudioWorklet, resampled to 16 kHz, and delivers
 * per-element PCM chunks via onAudio(index, pcm). It rescans for late joiners /
 * recycled elements and silence-gates each chunk. The track index is stable per
 * stream id (the basis for per-track speaker attribution in gmeet-speakers.ts).
 */

import { createPcmCaptureNode } from './pcm-capture.js';

export interface GmeetCaptureOptions {
  /** One per-element PCM chunk (already 16 kHz). index is the stable track index. */
  onAudio: (index: number, pcm: Float32Array) => void;
  log?: (msg: string) => void;
  targetSampleRate?: number;   // default 16000
  bufferSize?: number;         // default 4096
  silenceThreshold?: number;   // default 0.005 — skip near-silent chunks
  rescanMs?: number;           // default 15000 — discover late joiners
  findRetries?: number;        // default 10
  findDelayMs?: number;        // default 2000
  /** Streams the host tapped off the page's own playback, read on every scan. Meet can play a
   *  call through an AudioWorklet of its own with no media element on the page, and then these
   *  are the only streams that carry the meeting. */
  renderedStreams?: () => MediaStream[];
}

export interface GmeetCapture {
  start(): Promise<void>;
  stop(): void;
  /** Number of currently-connected participant streams. */
  streamCount(): number;
}

/** What one <audio>/<video> element holds, as far as the tap cares. */
export interface MediaElementFacts {
  tag: 'audio' | 'video';
  paused: boolean;
  hasStream: boolean;
  audioTracks: number;
  liveAudioTracks: number;
  mutedAudioTracks: number;
}

/**
 * One log line saying what the page holds when no stream could be tapped. The tap takes an
 * element that is playing and whose stream has an audio track; a meeting can be silent to the bot
 * because Meet rendered no elements, because they are paused, or because their streams carry no
 * audio, and a bare stream count of zero cannot tell those three apart.
 */
export function summarizeMediaElements(elements: MediaElementFacts[]): string {
  if (elements.length === 0) return 'no audio or video elements on the page';
  const count = (pick: (e: MediaElementFacts) => boolean | number) => elements.filter((e) => !!pick(e)).length;
  const sum = (pick: (e: MediaElementFacts) => number) => elements.reduce((total, e) => total + pick(e), 0);
  return (
    `${count((e) => e.tag === 'audio')} audio + ${count((e) => e.tag === 'video')} video element(s): ` +
    `${count((e) => e.paused)} paused, ${count((e) => e.hasStream)} with a stream, ` +
    `${count((e) => e.audioTracks)} with an audio track (${sum((e) => e.liveAudioTracks)} live, ${sum((e) => e.mutedAudioTracks)} muted), ` +
    `${count((e) => !e.paused && e.audioTracks > 0)} tappable`
  );
}

/**
 * What makes two elements the same tap: the audio track, not the stream. One remote track can sit
 * in the page's own element and in a mirrored one (the remote-audio hook), each under a different
 * stream, and tapping both would deliver every word twice.
 */
export function tapKey(streamId: string, audioTrackIds: string[]): string {
  return audioTrackIds.length > 0 ? `track:${audioTrackIds[0]}` : `stream:${streamId}`;
}

/** The streams worth a tap: the page's element streams first, then the rendered ones, each
 *  audio track once and only while it is live. */
export function tappableStreams(elementStreams: MediaStream[], renderedStreams: MediaStream[]): MediaStream[] {
  const seen = new Set<string>();
  const out: MediaStream[] = [];
  for (const stream of [...elementStreams, ...renderedStreams]) {
    const live = stream.getAudioTracks().filter((t) => t.readyState === 'live');
    if (live.length === 0) continue;
    const key = tapKey(stream.id, live.map((t) => t.id));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stream);
  }
  return out;
}

export function createGmeetCapture(opts: GmeetCaptureOptions): GmeetCapture {
  const log = opts.log || (() => { /* silent */ });
  const SR = opts.targetSampleRate ?? 16000;
  const SILENCE = opts.silenceThreshold ?? 0.005;
  const RESCAN = opts.rescanMs ?? 15000;
  const FIND_RETRIES = opts.findRetries ?? 10;
  const FIND_DELAY = opts.findDelayMs ?? 2000;

  let running = false;
  let rescanTimer: ReturnType<typeof setInterval> | null = null;
  const connectedTaps = new Set<string>();
  const contexts: AudioContext[] = [];
  let nextIndex = 0;

  const keyOf = (stream: MediaStream): string => tapKey(stream.id, stream.getAudioTracks().map((t) => t.id));

  function findMediaElements(): HTMLMediaElement[] {
    return Array.from(document.querySelectorAll('audio, video')).filter((el: any) =>
      !el.paused &&
      el.srcObject instanceof MediaStream &&
      el.srcObject.getAudioTracks().length > 0
    ) as HTMLMediaElement[];
  }

  function mediaElementFacts(): MediaElementFacts[] {
    return Array.from(document.querySelectorAll('audio, video')).map((el: any) => {
      const tracks: MediaStreamTrack[] = el.srcObject instanceof MediaStream ? el.srcObject.getAudioTracks() : [];
      return {
        tag: el.tagName === 'AUDIO' ? 'audio' : 'video',
        paused: !!el.paused,
        hasStream: el.srcObject instanceof MediaStream,
        audioTracks: tracks.length,
        liveAudioTracks: tracks.filter((t) => t.readyState === 'live').length,
        mutedAudioTracks: tracks.filter((t) => t.muted).length,
      };
    });
  }

  // Said at the start and on the first few rescans that still have nothing: enough to see whether
  // the page changes, without a line every 15 s for a meeting that is simply empty.
  let emptyReports = 4;
  function reportIfNothingTapped(when: string): void {
    if (connectedTaps.size > 0 || emptyReports <= 0) return;
    emptyReports--;
    try { log(`no stream to tap ${when}: ${summarizeMediaElements(mediaElementFacts())}`); } catch { /* diagnostic only */ }
  }

  function findStreams(): MediaStream[] {
    let rendered: MediaStream[] = [];
    try { rendered = opts.renderedStreams?.() ?? []; } catch { /* a host registry that is not there yet */ }
    return tappableStreams(findMediaElements().map((el: any) => el.srcObject as MediaStream), rendered);
  }

  function connectStream(stream: MediaStream, index: number): boolean {
    try {
      if (!stream || stream.getAudioTracks().length === 0) return false;
      const key = keyOf(stream);
      if (connectedTaps.has(key)) return false;

      const ctx = new AudioContext({ sampleRate: SR });
      // Chrome's autoplay policy can create the context SUSPENDED (no user gesture) → the worklet
      // never runs → zero PCM even while people talk. Resume it explicitly. (L4 capture fix.)
      void ctx.resume().then(() => log(`stream ${index} ctx.state=${ctx.state}`)).catch(() => { /* */ });
      const source = ctx.createMediaStreamSource(stream);
      // AudioWorklet (audio-thread) instead of the deprecated ScriptProcessor,
      // which duplicates/drops buffers under main-thread load — the captured-audio
      // stutter. connectStream is sync, so wire the node when addModule resolves.
      let seen = 0, emitted = 0; // L4 frame-flow diagnostic
      createPcmCaptureNode(ctx, (data) => {
        if (!running) return;
        seen++;
        let maxVal = 0;
        for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > maxVal) maxVal = a; }
        if (maxVal > SILENCE) { emitted++; if (emitted === 1 || emitted % 100 === 0) log(`stream ${index} AUDIO seen=${seen} emitted=${emitted} max=${maxVal.toFixed(3)}`); opts.onAudio(index, data); } // worklet already yields a fresh copy
        else if (seen % 250 === 0) log(`stream ${index} silent seen=${seen} emitted=${emitted} max=${maxVal.toFixed(4)} ctx=${ctx.state}`);
      }).then((node) => { source.connect(node); node.connect(ctx.destination); })
        .catch((err: any) => console.log(`[gmeet-capture] worklet init failed: ${err?.message}`));
      connectedTaps.add(key);
      contexts.push(ctx);

      const track = stream.getAudioTracks()[0];
      track.addEventListener('ended', () => { connectedTaps.delete(key); });

      log(`stream ${index} connected (track ${track.id.substring(0, 8)})`);
      return true;
    } catch (err: any) {
      log(`stream ${index} error: ${err.message}`);
      return false;
    }
  }

  return {
    async start(): Promise<void> {
      if (running) return;
      running = true;

      let streams: MediaStream[] = [];
      for (let attempt = 0; attempt < FIND_RETRIES && running; attempt++) {
        streams = findStreams();
        if (streams.length > 0) break;
        await new Promise(r => setTimeout(r, FIND_DELAY));
      }
      if (!running) return;

      for (let i = 0; i < streams.length; i++) {
        if (connectStream(streams[i], i)) nextIndex = i + 1;
      }
      nextIndex = Math.max(nextIndex, streams.length);

      rescanTimer = setInterval(() => {
        if (!running) return;
        for (const stream of findStreams()) {
          if (!connectedTaps.has(keyOf(stream))) {
            if (connectStream(stream, nextIndex)) nextIndex++;
          }
        }
        reportIfNothingTapped('on rescan');
      }, RESCAN);

      log(`capture started with ${connectedTaps.size} stream(s)`);
      reportIfNothingTapped('at start');
    },

    stop(): void {
      running = false;
      if (rescanTimer !== null) { clearInterval(rescanTimer); rescanTimer = null; }
      for (const ctx of contexts) { try { ctx.close(); } catch { /* ignore */ } }
      contexts.length = 0;
      connectedTaps.clear();
      nextIndex = 0;
      log('capture stopped');
    },

    streamCount(): number { return connectedTaps.size; },
  };
}
