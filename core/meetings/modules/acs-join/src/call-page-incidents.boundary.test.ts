/**
 * L3 - sound and hang failures in the real call page and a real headless chromium; only the SDK is a stand-in
 * (page/stand-in-sdk.ts). A case marked `slips` is a known gap: it is reported without failing the run, and
 * fails once it starts to pass. Skips, loudly, where no chromium starts.
 * Run: npx tsx src/call-page-incidents.boundary.test.ts
 */
import { build } from 'esbuild';
import type { Page } from 'playwright';
import { fileURLToPath } from 'node:url';
import { launchCallBrowser, type CallBrowser } from './browser.js';
import { openCallPage, type CallPage } from './call-page.js';
import type { PageEvent } from './protocol.js';

const AUDIBLE = 0.005;
const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
const standIn = here('./page/stand-in-sdk.ts');
const { outputFiles: [bundle] } = await build({
  entryPoints: [here('./page/main.ts')], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome120',
  alias: { '@azure/communication-calling': standIn, '@azure/communication-common': standIn, '@azure/communication-chat': standIn },
});

/** The page with the stand-in's bundle served in place of the built one. */
const withBundle = (page: Page): Page => new Proxy(page, {
  get(target, name) {
    if (name === 'route') {
      return (url: string, handler: Parameters<Page['route']>[1]) => target.route(url, async (route, request) => {
        if (new URL(request.url()).pathname === '/page.js') await route.fulfill({ contentType: 'text/javascript', body: bundle.text });
        else await handler(route, request);
      });
    }
    const value = Reflect.get(target, name) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const within = async (ms: number, holds: () => boolean): Promise<boolean> => {
  for (const until = Date.now() + ms; Date.now() < until;) { if (holds()) return true; await sleep(100); }
  return holds();
};

interface Scene {
  browser: CallBrowser;
  call: CallPage;
  events: PageEvent[];
  /** Run in the page, against the stand-in call. */
  act(script: string): Promise<unknown>;
  /** Forget what was reported so far. */
  forget(): void;
  heard(ms?: number): Promise<boolean>;
  faulted(): boolean;
}

interface Case { what: string; slips?: string; play(s: Scene): Promise<boolean> }

const capture = (s: Scene) => s.call.run('startCapture', { timesliceMs: 500 });
const cases: Case[] = [
  {
    what: 'a participant is heard',
    async play(s) { await s.act('standIn.addStream()'); await capture(s); return s.heard(); },
  },
  {
    what: 'a participant drops and comes back on a new stream: heard again',
    async play(s) {
      await s.act('window.first = standIn.addStream()'); await capture(s);
      const before = await s.heard();
      await s.act('standIn.removeStream(window.first)'); await sleep(1_500); s.forget();
      const between = await s.heard(1_500);
      await s.act('standIn.addStream()');
      return before && !between && s.heard();
    },
  },
  {
    what: 'a new track arrives in a stream whose first track has ended: heard again',
    async play(s) {
      await s.act('window.first = standIn.addStream()'); await capture(s); await s.heard();
      await s.act('window.first.endTracks()'); await sleep(1_500); s.forget();
      const between = await s.heard(1_500);
      await s.act('window.first.addTrack()');
      return !between && s.heard();
    },
  },
  {
    what: 'the SDK is not ready with the sound at the first try: heard within 15 s',
    slips: 'the page asks once and not again until the streams change',
    async play(s) { await s.act('standIn.addStream(1)'); await capture(s); return s.heard(15_000); },
  },
  {
    what: 'the browser cannot build a recorder: the start of the capture fails',
    slips: 'the recorder gives up silently and the capture reports success',
    async play(s) {
      await s.act("MediaRecorder = class { static isTypeSupported() { return true; } constructor() { throw new Error('no encoder'); } }");
      return !(await capture(s)).ok || s.faulted();
    },
  },
  {
    what: 'the recorder stops by itself mid-call: it goes on, or the page says so',
    slips: 'the recording ends with a normal final part while the bot stays in the call',
    async play(s) {
      await s.act('{ const start = MediaRecorder.prototype.start; MediaRecorder.prototype.start = function (...a) { window.recorder = this; return start.apply(this, a); }; }');
      await s.act('standIn.addStream()'); await capture(s);
      await within(5_000, () => s.events.some((e) => e.type === 'chunk'));
      await s.act('window.recorder.stop()'); await sleep(1_500); s.forget();
      return within(10_000, () => s.faulted() || s.events.some((e) => e.type === 'chunk'));
    },
  },
  {
    what: 'a hung page stops reporting its level, and its browser can still be closed',
    async play(s) {
      await capture(s);
      const alive = await within(3_000, () => s.events.some((e) => e.type === 'level'));
      void s.act('for (;;) { /* hangs */ }').catch(() => { /* the browser is closed under it */ });
      await sleep(1_000); s.forget();
      const quiet = !(await within(3_000, () => s.events.some((e) => e.type === 'level')));
      const closed = await Promise.race([s.browser.close().then(() => true), sleep(10_000).then(() => false)]);
      return alive && quiet && closed;
    },
  },
];

let failed = 0;
let slipped = 0;
for (const c of cases) {
  let browser: CallBrowser;
  try { browser = await launchCallBrowser({ executablePath: process.env.BOT_ACS_CHROMIUM_PATH }); } catch (e) {
    console.log(`SKIPPED: no chromium starts here (${(e as Error).message.split('\n')[0]})`);
    process.exit(0);
  }
  const events: PageEvent[] = [];
  const call = await openCallPage(withBundle(browser.page), (event) => { events.push(event); });
  await call.run('join', { token: 'x', meetingLink: 'x', displayName: 'Notetaker' });
  const scene: Scene = {
    browser, call, events,
    act: (script) => browser.page.evaluate(`(() => { ${script} })()`),
    forget: () => { events.length = 0; },
    heard: (ms = 5_000) => within(ms, () => events.some((e) => e.type === 'level' && e.peak > AUDIBLE)),
    faulted: () => events.some((e) => e.type === 'fault'),
  };
  await scene.act("standIn.enter('Connected')");
  let passed = false;
  let error: unknown;
  try { passed = await c.play(scene); } catch (e) { error = e; }
  await browser.close();
  if (error || (!passed && !c.slips)) { failed++; console.log(`  FAIL  ${c.what}${error ? ` - ${String(error)}` : ''}`); }
  else if (passed && c.slips) { failed++; console.log(`  FAIL  ${c.what} - passes now: remove its \`slips\` mark`); }
  else if (c.slips) { slipped++; console.log(`  SLIPS ${c.what} - ${c.slips}`); }
  else console.log(`  ok    ${c.what}`);
}
console.log(`acs call page incidents: ${cases.length - failed - slipped} handled, ${slipped} slip through, ${failed} failed`);
process.exit(failed ? 1 : 0);
