/**
 * L2 - the meeting client seam: which client a bot gets, and what the web client does with the browser
 * parts behind it. The browser functions are fakes; no page is ever opened.
 * Run: npx tsx src/meeting-client.test.ts
 */
import type { BrowserSession } from './capture-bridge.js';
import type { Invocation, Platform } from './config.js';
import type { LifecycleEvent } from './contracts.js';
import { createMeetingClient, resolveTeamsJoinPath, type BrowserParts, type CaptureSinks } from './meeting-client.js';
import { listensToChat, meetingChatFor } from './meeting-chat.js';
import { createOrchestrator } from './orchestrator.js';
import type { BotPipeline } from './pipeline.js';
import type { JoinDriver, TeamsJoinPath } from './ports.js';
import { createParticipantPresence } from './participant-presence.js';
import { createRemoteAudioActivityTap } from './aloneness.js';
import { createSpeakerTimeline } from './speaker-timeline.js';
import type { BotRecordingSink } from './recording.js';
import { noopActs, noopAloneness } from './test-doubles.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

const inv = (platform: Platform, over: Partial<Invocation> = {}): Invocation => ({
  platform, meetingUrl: 'https://example.test/m', botName: 'Notetaker', redisUrl: 'redis://r:6379',
  connectionId: 'sess', nativeMeetingId: 'native', meeting_id: 7, ...over,
});

const CHAT_ENV = { BOT_JOIN_NOTICE: 'recorded', BOT_CHAT_HELP: 'help text', BOT_CHAT_KEEPALIVE: 'off' };

/** Browser parts that write down every call, over a page that is only an identity. */
function fakeBrowser(over: Partial<BrowserParts> = {}) {
  const calls: string[] = [];
  const seen: { bridgeOptions?: { listenTeamsChat?: boolean }; bridgeChat?: CaptureSinks['onChat']; keepOpen?: boolean; joinNotBefore?: string } = {};
  const page = { fake: 'page' } as unknown as BrowserSession['page'];
  const join: JoinDriver = {
    async join() { calls.push('join'); return 'admitted'; },
    onRemoval() { return () => { /* */ }; },
    async leave() { calls.push('leave'); },
    async withdraw() { calls.push('withdraw'); },
  };
  const parts: Partial<BrowserParts> = {
    async launch() { calls.push('launch'); return { page, async close() { calls.push('close'); } } as unknown as BrowserSession; },
    joinDriver: (_page, _inv, opts) => { seen.joinNotBefore = opts?.joinNotBefore; return join; },
    captureBridge: async (_page, _inv, _engine, _telemetry, onChat, _activity, _timeline, options) => {
      calls.push('capture'); seen.bridgeChat = onChat; seen.bridgeOptions = options;
      return async () => { calls.push('capture-stop'); };
    },
    recordingTap: async (_page, _inv, _recording, onStarted) => { calls.push('record'); onStarted?.(1000); return async () => { calls.push('record-stop'); }; },
    speakController: () => ({ async speak() { /* */ }, async stop() { /* */ } }),
    async sendTeamsChat(_page, text, options) { calls.push(`teams:${text}`); seen.keepOpen = options?.keepOpen; return { ok: true }; },
    async openTeamsChat() { calls.push('open-chat'); return { ok: true }; },
    async refreshTeamsChat() { return { ok: true }; },
    async nudgeTeams() { return true; },
    async sendMeetChat(_page, text) { calls.push(`meet:${text}`); return { ok: true }; },
    ...over,
  } as Partial<BrowserParts>;
  return { calls, seen, parts };
}

function fakeEngine(calls: string[]): BotPipeline {
  return { async start() { calls.push('engine'); }, async stop() { calls.push('engine-stop'); } } as unknown as BotPipeline;
}

const sinks = (over: Partial<CaptureSinks> = {}): CaptureSinks => ({
  speakerTimeline: createSpeakerTimeline(), presence: createParticipantPresence(), remoteAudio: createRemoteAudioActivityTap(), ...over,
});

async function clientFor(platform: Platform, path: TeamsJoinPath, env: NodeJS.ProcessEnv = CHAT_ENV, over: Partial<BrowserParts> = {}) {
  const browser = fakeBrowser(over);
  const i = inv(platform);
  const client = await createMeetingClient(i, path, { env, engine: fakeEngine(browser.calls), chatListening: listensToChat(i, env), parts: browser.parts });
  return { ...browser, client, inv: i };
}

/** Run a whole meeting on `client`, ended by a stop, and return the terminal event. */
async function runMeeting(i: Invocation, client: Awaited<ReturnType<typeof createMeetingClient>>, joinPath?: TeamsJoinPath): Promise<LifecycleEvent> {
  const events: LifecycleEvent[] = [];
  const orchestrator = createOrchestrator(i, {
    lifecycle: { async emit(e) { events.push(e); if (e.status === 'active') setTimeout(() => orchestrator.stop('stopped'), 5); } },
    join: client.join, chat: client.chat, joinPath: client.joinPath ?? (() => joinPath),
    pipeline: { start: () => client.capture.start(sinks()), stop: () => client.capture.stop() },
    acts: noopActs(), aloneness: noopAloneness(),
  });
  await orchestrator.run();
  return events[events.length - 1];
}

async function main(): Promise<void> {
  // The join path is a deployment setting with one default and no silent reading of a wrong value.
  check('path: unset is the web client', resolveTeamsJoinPath({}) === 'web_client' && resolveTeamsJoinPath({ BOT_TEAMS_JOIN_PATH: ' ' }) === 'web_client');
  check('path: both values are read', resolveTeamsJoinPath({ BOT_TEAMS_JOIN_PATH: 'acs' }) === 'acs' && resolveTeamsJoinPath({ BOT_TEAMS_JOIN_PATH: 'web_client' }) === 'web_client');
  {
    let error = '';
    try { resolveTeamsJoinPath({ BOT_TEAMS_JOIN_PATH: 'teams_app' }); } catch (e) { error = String(e); }
    check('path: an unknown value is refused by name', error.includes('BOT_TEAMS_JOIN_PATH') && error.includes('teams_app'), error);
  }

  // Teams on ACS gets the ACS client (acs-client.test.ts); one that cannot be built leaves it to the web client.
  {
    const browser = fakeBrowser();
    let desktop = 0;
    const i = inv('teams');
    const client = await createMeetingClient(i, 'acs', {
      env: CHAT_ENV, engine: fakeEngine(browser.calls), chatListening: false, parts: browser.parts, startDesktop: async () => { desktop++; },
    });
    check('acs: no web client browser is launched for the ACS client', browser.calls.length === 0 && desktop === 0, JSON.stringify(browser.calls));
    const terminal = await runMeeting(i, client);
    check('acs: a client that cannot be built falls back, display first', desktop === 1 && browser.calls.join().startsWith('launch,join,capture'), browser.calls.join());
    check('acs: the terminal event names the path the bot was on', terminal.status === 'completed' && terminal.join_path === 'web_client', JSON.stringify(terminal));
  }

  // Google Meet does not know the setting.
  for (const path of ['web_client', 'acs'] as const) {
    const { client, calls, inv: i } = await clientFor('google_meet', path);
    const terminal = await runMeeting(i, client);
    check(`meet on ${path}: joins and completes as ever`, terminal.status === 'completed' && calls.includes('launch') && calls.includes('join'), JSON.stringify(calls));
    check(`meet on ${path}: no join path on the terminal event`, !('join_path' in terminal), JSON.stringify(terminal));
  }

  // The Teams web client: the same browser calls in the same order, around one orchestrated meeting.
  {
    const { client, calls, seen, inv: i } = await clientFor('teams', 'web_client', { ...CHAT_ENV, VEXA_JOIN_NOT_BEFORE: '2026-12-22T10:00:00Z' });
    const terminal = await runMeeting(i, client, 'web_client');
    await client.close();
    check('teams web: launch, join, capture, engine, then the stops and the leave',
      calls.join() === 'launch,join,capture,engine,capture-stop,engine-stop,leave,close', calls.join());
    check('teams web: the terminal event names the path', terminal.join_path === 'web_client', JSON.stringify(terminal));
    check('teams web: the join hold reaches the driver', seen.joinNotBefore === '2026-12-22T10:00:00Z', String(seen.joinNotBefore));
  }
  {
    let error = '';
    await clientFor('teams', 'web_client', CHAT_ENV, { async launch() { throw new Error('no display'); } }).catch((e) => { error = String(e); });
    check('teams web: a browser that will not launch rejects', error.includes('no display'), error);
  }

  // Recording: its start places the speaker timeline and the attendance on one clock.
  {
    const { client, calls } = await clientFor('teams', 'web_client');
    const recording = { chunk() { /* */ }, close() { /* */ }, async drain() { /* */ } } as BotRecordingSink;
    const s = sinks({ recording });
    s.speakerTimeline.record('Ada', 1500);
    await client.capture.start(s);
    check('capture: the recording origin reaches the timeline and the attendance',
      s.speakerTimeline.snapshot().recording_t0_ms === 1000 && s.presence.snapshot().participants !== undefined, JSON.stringify(s.speakerTimeline.snapshot()));
    await client.capture.stop();
    await client.capture.stop();
    check('capture: a second stop stops nothing twice', calls.filter((c) => c === 'record-stop').length === 1 && calls.filter((c) => c === 'capture-stop').length === 1, calls.join());
  }
  {
    const { client, calls } = await clientFor('teams', 'web_client', CHAT_ENV, { captureBridge: async () => { throw new Error('page gone'); } });
    let threw = false;
    await client.capture.start(sinks()).catch(() => { threw = true; });
    check('capture: a failed bridge does not throw, the engine still starts', !threw && calls.includes('engine'), calls.join());
  }

  // The Teams chat: read by the capture bridge, opened and written through the chat port.
  {
    const { client, calls, seen, inv: i } = await clientFor('teams', 'web_client');
    const heard: string[] = [];
    const chat = meetingChatFor(i, CHAT_ENV, client.chat, { leave: () => heard.push('leave'), discardRequested() { /* */ }, discard: () => heard.push('discard') });
    await client.capture.start(sinks({ onChat: (sender, text) => { void chat.commands?.handle({ sender, text }); } }));
    check('teams chat: the bridge reads it', seen.bridgeOptions?.listenTeamsChat === true, JSON.stringify(seen.bridgeOptions));
    await chat.afterAdmission?.post();
    check('teams chat: the notice, then the pane opened for reading', calls.indexOf('teams:recorded') >= 0 && calls.indexOf('teams:recorded') < calls.indexOf('open-chat'), calls.join());
    check('teams chat: the pane stays open between posts', seen.keepOpen === true);
    seen.bridgeChat?.('Ada', 'attend discard');
    await new Promise((r) => setTimeout(r, 5));
    check('teams chat: a command from the bridge is obeyed once', heard.join() === 'discard', heard.join());
    client.chat.stop();
    client.chat.stop();
  }
  {
    const env = { BOT_JOIN_NOTICE: 'recorded' };
    const { client, seen, inv: i } = await clientFor('teams', 'web_client', env);
    const chat = meetingChatFor(i, env, client.chat, { leave() { /* */ }, discardRequested() { /* */ }, discard() { /* */ } });
    await client.capture.start(sinks());
    await chat.afterAdmission?.post();
    check('teams chat, commands off: nobody reads it and the pane is not kept open', !chat.commands && seen.bridgeOptions?.listenTeamsChat === false && seen.keepOpen === false, JSON.stringify(seen));
  }

  // The other platforms: Meet gets the notice, Zoom has no chat to write to.
  {
    const { client, calls, inv: i } = await clientFor('google_meet', 'web_client');
    const chat = meetingChatFor(i, CHAT_ENV, client.chat, { leave() { /* */ }, discardRequested() { /* */ }, discard() { /* */ } });
    await chat.afterAdmission?.post();
    check('meet chat: the notice goes out, commands stay off', calls.includes('meet:recorded') && !chat.commands, calls.join());
    await chat.leaveNotice('quiet');
    check('meet chat: no leave notice', calls.filter((c) => c.startsWith('meet:')).length === 1, calls.join());
  }
  {
    const { client } = await clientFor('zoom', 'web_client');
    const result = await client.chat.post('x');
    check('zoom chat: refused by name', !result.ok && result.reason === 'unsupported_platform', JSON.stringify(result));
  }

  if (failed) { console.error(`\nmeeting-client (L2): ${failed} check(s) FAILED.`); process.exit(1); }
  console.log('\nmeeting-client (L2): one client per platform and join path; only Teams over ACS falls back, to the web client.');
}

void main();
