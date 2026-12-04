/**
 * Sink capture - the meeting audio as the bot's PulseAudio record_sink hears it.
 *
 * Chromium plays every meeting sound into record_sink, its default output (entrypoint.sh), and the
 * sink's monitor is the loopback of all of it. Reading the meeting there instead of inside the page
 * makes the audio independent of how the platform renders it: Teams' newer stack decodes into a
 * renderer worklet or a WebRTC track and switches between them mid-call, and each page-side tap
 * that picked one path went deaf when Teams used the other.
 *
 * One ffmpeg writes two outputs: the recording (one continuous Ogg/Opus stream, sliced into
 * recording.v1 chunks per timeslice, so the server's byte-concat master is that stream) and 16 kHz
 * mono PCM for the live consumers. A dead ffmpeg is replaced by a new one into the same recording:
 * its stream starts with its own Ogg headers, and chained Ogg streams decode as one recording, which
 * a second webm header in the middle of a webm would not.
 */

import { execFile, spawn } from 'child_process';

/** The ffmpeg reading the sink, behind the two outputs and the exit this module needs. */
export interface SinkProcess {
  onRecording(cb: (bytes: Uint8Array) => void): void;
  /** s16le, 16 kHz, mono. */
  onPcm(cb: (bytes: Uint8Array) => void): void;
  onExit(cb: (code: number | null) => void): void;
  /** Ask ffmpeg to finish (it writes the last Ogg page) and resolve once it has exited. */
  stop(): Promise<void>;
}

export interface SinkClock {
  now(): number;
  /** Run fn every ms; returns the cancel. */
  every(ms: number, fn: () => void): () => void;
}

export interface SinkCaptureOptions {
  spawn: () => SinkProcess;
  timesliceMs: number;
  clock?: SinkClock;
  onChunk: (seq: number, isFinal: boolean, bytes: Uint8Array) => void;
  /** Live 16 kHz mono frames, samples in [-1, 1]. */
  onPcm?: (pcm: Float32Array) => void;
  /** Epoch ms of the first audio: the recording's t=0, which the speaker timeline is aligned to. */
  onStarted?: (tMs: number) => void;
  /** ffmpeg died and a new one was started into the same recording. */
  onRestart?: (reason: string) => void;
  /** The sink capture gave up and nothing more will arrive. Before the health check passes, it
   *  sends no chunk at all, so the page recorder can own the recording from seq 0. */
  onFailed?: (reason: string) => void;
  /** Whether Chromium has an output stream on record_sink (pactl's sink-inputs). Asked once,
   *  healthCheckAfterMs in: a sink nobody plays into stays silent through a talking meeting,
   *  and its silence alone cannot tell that apart from a quiet one. */
  chromiumPlaying?: () => Promise<boolean>;
  healthCheckAfterMs?: number;
}

/** More deaths than this inside RESTART_WINDOW_MS means ffmpeg cannot run here: stop trying. */
const MAX_DEATHS = 3;
const RESTART_WINDOW_MS = 60_000;

export interface SinkCapture {
  stop(): Promise<void>;
}

const systemClock: SinkClock = {
  now: () => Date.now(),
  every: (ms, fn) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
};

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function startSinkCapture(opts: SinkCaptureOptions): SinkCapture {
  const clock = opts.clock ?? systemClock;
  let pending: Uint8Array[] = [];
  let seq = 0;
  let started = false;
  let stopping = false;
  let closed = false;
  let deaths: number[] = [];
  let proc: SinkProcess;

  const flush = (isFinal: boolean): void => {
    const bytes = concat(pending);
    pending = [];
    opts.onChunk(seq++, isFinal, bytes);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    cancel();
    flush(true);
  };

  // Giving up before the health verdict sends nothing at all: the recording is still unclaimed and
  // the page recorder takes it from seq 0.
  const abandon = (reason: string): void => {
    if (closed) return;
    closed = true;
    cancel();
    pending = [];
    void proc.stop().catch(() => { /* already gone */ });
    opts.onFailed?.(reason);
  };

  const run = (): void => {
    const current = opts.spawn();
    proc = current;
    // A pipe read can end between the two bytes of a sample; the odd byte waits for the next read.
    let carry: Uint8Array = new Uint8Array(0);

    current.onRecording((bytes) => { pending.push(bytes); });
    current.onPcm((read) => {
      if (!started) { started = true; opts.onStarted?.(clock.now()); }
      const bytes = carry.length ? concat([carry, read]) : read;
      const whole = bytes.length & ~1;
      carry = bytes.slice(whole);
      const view = new DataView(bytes.buffer, bytes.byteOffset, whole);
      const pcm = new Float32Array(whole >> 1);
      for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(i * 2, true) / 32768;
      opts.onPcm?.(pcm);
    });
    current.onExit((code) => {
      if (stopping || closed || current !== proc) return;
      const reason = `ffmpeg exited with code ${code}`;
      const now = clock.now();
      deaths = [...deaths.filter((t) => now - t < RESTART_WINDOW_MS), now];
      if (deaths.length >= MAX_DEATHS) {
        const failure = `${reason}, ${deaths.length} times in ${RESTART_WINDOW_MS / 1000} s`;
        if (verdictPending) { abandon(failure); return; }
        close();
        opts.onFailed?.(failure);
        return;
      }
      opts.onRestart?.(reason);
      // Each ffmpeg writes a whole Ogg stream; chained Ogg streams decode as one recording.
      run();
    });
  };

  // Until the health check passes, the audio is held: an abandoned sink must have sent nothing.
  let verdictPending = Boolean(opts.chromiumPlaying);
  const cancel = clock.every(opts.timesliceMs, () => { if (!verdictPending) flush(false); });
  run();

  if (opts.chromiumPlaying) {
    const probe = opts.chromiumPlaying;
    const cancelCheck = clock.every(opts.healthCheckAfterMs ?? 10_000, () => {
      cancelCheck();
      void probe().catch(() => false).then((playing) => {
        if (closed || stopping) return;
        if (playing) { verdictPending = false; return; }
        abandon('Chromium is not playing into record_sink');
      });
    });
  }

  return {
    async stop() {
      if (closed) return;
      stopping = true;
      cancel();
      await proc.stop();
      close();
    },
  };
}

/** The PulseAudio source the meeting is heard on: the monitor of Chromium's default output. */
export const RECORD_SINK = 'record_sink';

/**
 * The real ffmpeg: record_sink's monitor at the rate the sink runs (48 kHz stereo, entrypoint.sh),
 * Ogg/Opus to stdout for the recording, 16 kHz mono s16le to fd 3 for the live consumers.
 * `-flush_packets 1` and one-second Ogg pages keep a timeslice from holding audio back. On the PCM
 * output it also keeps ffmpeg from batching ~2 s per write, which would make the first read - the
 * recording's start stamp the speaker timeline is aligned to - and every presence frame late.
 */
export function spawnSinkFfmpeg(log: (m: string) => void = (m) => console.log(`[bot] ${m}`)): SinkProcess {
  const args = [
    '-hide_banner', '-nostats', '-loglevel', 'warning',
    '-f', 'pulse', '-sample_rate', '48000', '-channels', '2', '-i', `${RECORD_SINK}.monitor`,
    '-map', '0:a', '-c:a', 'libopus', '-b:a', '64k', '-page_duration', '1000000', '-flush_packets', '1', '-f', 'ogg', 'pipe:1',
    '-map', '0:a', '-ac', '1', '-ar', '16000', '-flush_packets', '1', '-f', 's16le', 'pipe:3',
  ];
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const pcmOut = child.stdio[3] as NodeJS.ReadableStream;
  let exited = false;
  const exitWaiters: ((code: number | null) => void)[] = [];
  const finish = (code: number | null): void => {
    if (exited) return;
    exited = true;
    for (const w of exitWaiters) w(code);
  };
  child.on('exit', (code) => finish(code));
  child.on('error', (e) => { log(`sink-capture: ffmpeg spawn error: ${e.message}`); finish(null); });
  child.stderr?.on('data', (d: Buffer) => {
    for (const line of d.toString().split('\n')) if (line.trim()) log(`sink-capture: ffmpeg: ${line.trim()}`);
  });
  return {
    onRecording: (cb) => { child.stdout?.on('data', (d: Buffer) => cb(new Uint8Array(d))); },
    onPcm: (cb) => { pcmOut.on('data', (d: Buffer) => cb(new Uint8Array(d))); },
    onExit: (cb) => { exitWaiters.push(cb); },
    stop: () => new Promise<void>((resolve) => {
      if (exited) { resolve(); return; }
      exitWaiters.push(() => resolve());
      // SIGINT lets ffmpeg write the last Ogg page; a wedged one is killed.
      child.kill('SIGINT');
      setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 5_000).unref();
    }),
  };
}

/**
 * Whether anything plays into record_sink. ffmpeg reads the sink as a source output, so every
 * sink input on it is Chromium's.
 */
export async function chromiumPlayingIntoRecordSink(): Promise<boolean> {
  const run = (args: string[]): Promise<string> => new Promise((resolve, reject) => {
    execFile('pactl', args, { timeout: 5_000 }, (e, out) => (e ? reject(e) : resolve(out)));
  });
  const sinks = await run(['list', 'short', 'sinks']);
  const sinkIndex = sinks.split('\n').map((l) => l.split('\t')).find((f) => f[1] === RECORD_SINK)?.[0];
  if (sinkIndex === undefined) return false;
  const inputs = await run(['list', 'short', 'sink-inputs']);
  return inputs.split('\n').map((l) => l.split('\t')).some((f) => f[1] === sinkIndex);
}
