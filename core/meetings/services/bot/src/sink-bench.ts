/**
 * Sink bench - the PulseAudio sink capture against a scripted page, inside the real bot image.
 *
 * Run in a pod of the bot image with BOT_WORKER_ENTRY=dist/sink-bench.js, so entrypoint.sh brings up
 * Xvfb and PulseAudio exactly as for a meeting. Chromium opens a local page that plays bursts of
 * tone through the paths a meeting page uses, on a fixed schedule, and switches between them the way
 * Teams' newer stack does mid-call. The real startSinkCapture, ffmpeg, presence gate and activity tap
 * hear it; the bench then decodes the recording it made and checks both against the schedule.
 *
 *   BENCH_SCENARIO=paths    (default) the schedule below, with ffmpeg killed once mid-run
 *   BENCH_SCENARIO=no-sink  record_sink is unloaded before Chromium starts: the capture must fail
 *                           before sending any chunk, so the page recorder can own the recording
 *
 * Prints one PASS/FAIL line per check and exits 1 on any failure.
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAuthenticatedBrowserArgs, launchPersistentBrowser, makeEphemeralProfileDir } from '@vexa/remote-browser';
import { getJoinBrowserArgs } from '@vexa/join';
import { createRemoteAudioActivityTap } from './aloneness.js';
import { NEAR_SILENCE_PEAK } from './audio-source.js';
import { makeRemoteAudioEnergyTap } from './capture-bridge.js';
import { chromiumPlayingIntoRecordSink, spawnSinkFfmpeg, startSinkCapture } from './sink-capture.js';

/** What plays when, in seconds from the page's start. */
const SCHEDULE: { from: number; to: number; path: 'worklet' | 'element' | 'both' | 'none' | 'noise' }[] = [
  { from: 0, to: 20, path: 'worklet' },    // Teams' renderer worklet output
  { from: 20, to: 40, path: 'element' },   // a WebRTC-track-style <audio> element
  { from: 40, to: 60, path: 'none' },      // digital silence
  { from: 60, to: 75, path: 'noise' },     // comfort-noise level, under the presence gate
  { from: 75, to: 95, path: 'both' },      // both at once; ffmpeg is killed at KILL_AT_S
  { from: 95, to: 100, path: 'none' },
];
const RUN_S = 100;
const KILL_AT_S = 85;

const PAGE = `<!doctype html><html><body><script>
const ctx = new AudioContext({ sampleRate: 48000 });
const worklet = \`registerProcessor('bench', class extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.t = 0; this.port.onmessage = (e) => { this.on = e.data; }; }
  process(_i, outputs) {
    for (const ch of outputs[0]) for (let i = 0; i < ch.length; i++) {
      const t = (this.t + i) / sampleRate;
      ch[i] = this.on ? 0.3 * Math.sin(2 * Math.PI * 440 * t) * (Math.floor(t * 4) % 2) : 0;
    }
    this.t += outputs[0][0].length;
    return true;
  }
});\`;
window.bench = (async () => {
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'application/javascript' })));
  const node = new AudioWorkletNode(ctx, 'bench');
  node.connect(ctx.destination);
  const osc = ctx.createOscillator(); osc.frequency.value = 660;
  const gate = ctx.createGain(); gate.gain.value = 0;
  const dest = ctx.createMediaStreamDestination();
  osc.connect(gate).connect(dest); osc.start();
  const el = new Audio(); el.srcObject = dest.stream; await el.play();
  const noise = ctx.createBufferSource();
  const buf = ctx.createBuffer(1, 48000, 48000);
  const d = buf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.002;
  noise.buffer = buf; noise.loop = true;
  const noiseGain = ctx.createGain(); noiseGain.gain.value = 0;
  noise.connect(noiseGain).connect(ctx.destination); noise.start();
  await ctx.resume();
  return {
    set(path) {
      node.port.postMessage(path === 'worklet' || path === 'both');
      gate.gain.value = path === 'element' || path === 'both' ? 0.3 : 0;
      noiseGain.gain.value = path === 'noise' ? 1 : 0;
    },
  };
})();
</script></body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`[sink-bench] ${ok ? 'PASS' : 'FAIL'}  ${name} (${detail})`);
  if (!ok) failed++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pathAt = (s: number) => SCHEDULE.find((p) => s >= p.from && s < p.to)?.path ?? 'none';
const audible = (s: number) => ['worklet', 'element', 'both'].includes(pathAt(s));

/** Per-second RMS (dBFS) of a recording, decoded to 16 kHz mono. */
function secondLevels(file: string): number[] {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  const levels: number[] = [];
  for (let at = 0; at + 32000 <= pcm.length; at += 32000) {
    let sum = 0;
    for (let i = 0; i < 16000; i++) { const v = pcm.readInt16LE(at + i * 2) / 32768; sum += v * v; }
    levels.push(10 * Math.log10(sum / 16000 + 1e-12));
  }
  return levels;
}

async function main(): Promise<void> {
  const scenario = process.env.BENCH_SCENARIO ?? 'paths';
  if (scenario === 'no-sink') {
    spawnSync('pactl', ['unload-module', 'module-null-sink']);
  }

  const { context, page } = await launchPersistentBrowser({
    dataDir: makeEphemeralProfileDir(),
    args: [...getAuthenticatedBrowserArgs(), ...getJoinBrowserArgs()],
  });
  // AudioWorklet exists only in a secure context, which about:blank is not: serve the page from an
  // intercepted https origin instead.
  await page.route('https://sink-bench.test/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.goto('https://sink-bench.test/');
  await page.evaluate(() => (globalThis as any).bench);

  let t = Date.now();
  const activity = createRemoteAudioActivityTap({ now: () => t });
  activity.ready();
  const observe = makeRemoteAudioEnergyTap(activity);
  const chunks: Buffer[] = [];
  const finals: boolean[] = [];
  const restarts: string[] = [];
  const failures: string[] = [];
  const heard = new Set<number>();
  const start = Date.now();
  // Page time is judged from the stream itself: the capture's start stamp plus samples read, not
  // the wall clock a read arrives at, which lags by however much the pipe batched.
  let startedAt: number | undefined;
  let samples = 0;
  const capture = startSinkCapture({
    spawn: () => spawnSinkFfmpeg((m) => console.log(`[sink-bench] ${m}`)),
    timesliceMs: 15_000,
    chromiumPlaying: chromiumPlayingIntoRecordSink,
    healthCheckAfterMs: 10_000,
    onChunk: (_seq, isFinal, bytes) => { chunks.push(Buffer.from(bytes)); finals.push(isFinal); },
    onStarted: (at) => { startedAt = at; },
    onPcm: (pcm) => {
      const at = ((startedAt ?? Date.now()) - start) / 1000 + samples / 16000;
      samples += pcm.length;
      let peak = 0;
      for (const v of pcm) peak = Math.max(peak, Math.abs(v));
      if (peak <= NEAR_SILENCE_PEAK) return;
      t = Date.now();
      observe(pcm);
      heard.add(Math.floor(at));
    },
    onRestart: (r) => restarts.push(r),
    onFailed: (r) => failures.push(r),
  });

  const runS = scenario === 'no-sink' ? 20 : RUN_S;
  let killed = false;
  for (let s = 0; s < runS; s++) {
    await page.evaluate(async (path) => (await (globalThis as any).bench).set(path), pathAt(s));
    if (scenario === 'paths' && s === KILL_AT_S && !killed) {
      spawnSync('pkill', ['-x', 'ffmpeg']);
      killed = true;
    }
    await sleep(Math.max(0, start + (s + 1) * 1000 - Date.now()));
  }
  await capture.stop();
  await context.close();

  if (scenario === 'no-sink') {
    check('a missing record_sink fails the capture', failures.length === 1, failures.join('; ') || 'no failure');
    check('and sends no chunk, so the page recorder owns the recording', chunks.length === 0, `${chunks.length} chunks`);
    process.exit(failed ? 1 : 0);
  }

  check('Chromium was playing into record_sink (no fallback)', failures.length === 0, failures.join('; ') || 'healthy');
  check('one ffmpeg restart, from the kill', restarts.length === 1, restarts.join('; ') || 'none');
  check('the recording was closed with a final chunk', finals[finals.length - 1] === true, `${chunks.length} chunks`);

  const dir = mkdtempSync(join(tmpdir(), 'sink-bench-'));
  const file = join(dir, 'recording.ogg');
  writeFileSync(file, Buffer.concat(chunks));
  const levels = secondLevels(file);
  check('the recording is the whole run, restart included', Math.abs(levels.length - RUN_S) <= 2, `${levels.length} s of ${RUN_S}`);
  // The recording's second 0 is page time `offset`: ffmpeg starts after the page clock does.
  const offset = ((startedAt ?? start) - start) / 1000;
  console.log(`[sink-bench] recording starts ${offset.toFixed(2)} s after the page clock`);

  // The restart costs a moment and the page switches paths between two evaluate calls: a second
  // either side of each boundary is not judged.
  const judged = (s: number) => ![0, 20, 40, 60, 75, 95, KILL_AT_S, KILL_AT_S + 1].some((b) => Math.abs(s - b) <= 1);
  const loudMiss: number[] = [], quietMiss: number[] = [];
  for (let s = 0; s < RUN_S; s++) {
    const db = levels[Math.round(s - offset)];
    if (db === undefined || !judged(s)) continue;
    if (audible(s) && db < -30) loudMiss.push(s);
    if (!audible(s) && db > -45) quietMiss.push(s);
  }
  check('every scheduled second of tone is in the recording, whichever path played it', loudMiss.length === 0, loudMiss.length ? `quiet at ${loudMiss.join(',')} s` : 'all loud');
  check('the silent and noise stretches are quiet in the recording', quietMiss.length === 0, quietMiss.length ? `loud at ${quietMiss.join(',')} s` : 'all quiet');

  const presenceMiss: number[] = [], presenceFalse: number[] = [];
  for (let s = 0; s < RUN_S; s++) {
    if (!judged(s)) continue;
    if (audible(s) && !heard.has(s)) presenceMiss.push(s);
    if (!audible(s) && heard.has(s)) presenceFalse.push(s);
  }
  check('presence hears every second of tone', presenceMiss.length === 0, presenceMiss.length ? `deaf at ${presenceMiss.join(',')} s` : 'all heard');
  check('presence ignores digital silence and comfort-noise level', presenceFalse.length === 0, presenceFalse.length ? `heard at ${presenceFalse.join(',')} s` : 'none heard');

  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(`[sink-bench] crashed: ${e instanceof Error ? e.stack : String(e)}`); process.exit(2); });

