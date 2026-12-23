/**
 * L2 - failures the Teams web client had in production, replayed on the ACS client. Everything from the
 * orchestrator to the ACS client is the real thing, wired as in index.ts; only the call page (the SDK), the
 * web client behind the fallback and the clock are fakes.
 *
 * Each case says what should happen. A case marked `slips` does not get that yet: it is reported and does
 * not fail the run, but it does fail once it starts to pass, so the mark cannot outlive the gap.
 * Run: npx tsx src/acs-incident-replay.test.ts
 */
import { mock } from 'node:test';
import { createAcsClient, type AcsParts } from './acs-client.js';
import { createRemoteAudioActivityTap, createSilenceAlonenessSource, DEFAULT_ALONE_SILENCE_WINDOW_MS, DEFAULT_EMPTY_ROOM_WINDOW_MS, DEFAULT_NOBODY_JOINED_WINDOW_MS } from './aloneness.js';
import { CALL_LOST_DEFAULT_WINDOW_MS, createCallLostWatch, startCallLostMonitor } from './call-lost.js';
import type { Invocation } from './config.js';
import type { LifecycleEvent } from './contracts.js';
import type { MeetingClient } from './meeting-client.js';
import { createOrchestrator } from './orchestrator.js';
import { createParticipantPresence } from './participant-presence.js';
import { createSpeakerTimeline } from './speaker-timeline.js';
import type { RemovalKind } from './ports.js';
import { noopActs } from './test-doubles.js';
import { withWebClientFallback } from './web-client-fallback.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LOBBY_MS = 15 * MINUTE;

const inv = {
  platform: 'teams', meetingUrl: 'https://teams.microsoft.com/l/meetup-join/x', botName: 'Notetaker', redisUrl: 'redis://r', connectionId: 'sess',
  nativeMeetingId: 'n', meeting_id: 7, token: 't', meetingApiCallbackUrl: 'http://meeting-api/callback', automaticLeave: { waitingRoomTimeout: LOBBY_MS },
} as Invocation;

type Page = Parameters<AcsParts['create']>[0]['page'];
type Person = { name: string; speaking?: boolean };
type Event = Record<string, unknown> & { type: string };

/** The call page as Node sees it, with the SDK's side played by the case. */
function fakeCallPage() {
  let emit: (event: Event) => void = () => { /* not opened yet */ };
  let closed = false;
  let hung = false;
  let inCall = false;
  const handlers = new Map<string, () => void>();
  const ran: string[] = [];
  const answers: Record<string, () => unknown> = {};
  const state = (name: string, end: { code?: number; subCode?: number } = {}): void => {
    if (hung) return;
    inCall = name !== 'Disconnected';
    emit({ type: 'state', state: name, at: Date.now(), ...end });
  };
  const page = {
    async exposeFunction(_name: string, fn: typeof emit) { emit = fn; },
    async route() { /* nothing is fetched */ },
    async goto() { /* nothing is loaded */ },
    async evaluate(_fn: unknown, { command }: { command: string }) {
      if (closed) throw new Error('page closed');
      ran.push(command);
      if (hung) return new Promise(() => { /* a hung page never answers */ });
      if (answers[command]) return answers[command]();
      if (command === 'hangUp' && inCall) state('Disconnected', { code: 0, subCode: 0 });
      return { ok: true, ...(command === 'recentChat' ? { messages: [] } : {}) };
    },
    on(event: string, fn: () => void) { handlers.set(event, fn); },
    isClosed: () => closed,
    async close() { closed = true; handlers.get('close')?.(); },
  } as unknown as Page;
  return {
    page, ran, answers, state,
    roster(...people: Person[]) {
      if (!hung) emit({ type: 'roster', at: Date.now(), participants: people.map((p, i) => ({ id: `id-${i}`, name: p.name, speaking: p.speaking ?? false })) });
    },
    level(peak: number) { if (!hung) emit({ type: 'level', at: Date.now(), peak }); },
    fault(stage: string, message: string) { emit({ type: 'fault', stage, message }); },
    crash() { hung = true; handlers.get('crash')?.(); },
    hang() { hung = true; },
  };
}

/** One meeting under a mocked clock. The case drives it with `pass`, and reads how it ended. */
async function meeting(options: { credentialStatus?: number } = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-01T09:00:00Z') });
  const call = fakeCallPage();
  const events: LifecycleEvent[] = [];
  const fallbacks: string[] = [];
  const logs: string[] = [];
  const print = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };

  const webClient = async (): Promise<MeetingClient> => ({
    join: {
      async join(report) { await report('active'); return { outcome: 'admitted' }; },
      onRemoval() { return () => { /* never removed */ }; },
      async leave() { /* nothing to leave */ }, async withdraw() { /* nothing to withdraw */ },
    },
    chat: { async post() { return { ok: true }; }, async listen() { return { ok: true }; }, stop() { /* nothing runs */ } },
    capture: { async start() { /* not under test */ }, async stop() { /* not under test */ } },
    async close() { /* no browser */ },
  });
  const client = await withWebClientFallback({
    acs: () => createAcsClient(inv, {}, {
      launch: async () => ({ page: call.page, async close() { await call.page.close(); } }),
      fetch: async () => new Response(JSON.stringify({ token: 'secret', user_id: '8:acs:bot', endpoint: 'https://acs.example', expires_on: '2026-12-02T09:00:00Z' }), { status: options.credentialStatus ?? 200 }),
    }),
    webClient,
    onFallback: (reason) => { fallbacks.push(reason); },
  });

  const activity = createRemoteAudioActivityTap();
  const aloneness = createSilenceAlonenessSource({
    activity, windowMs: DEFAULT_ALONE_SILENCE_WINDOW_MS, emptyRoomMs: DEFAULT_EMPTY_ROOM_WINDOW_MS, nobodyJoinedMs: DEFAULT_NOBODY_JOINED_WINDOW_MS,
  });
  const removed = new Set<(kind?: RemovalKind) => void>();
  const watch = createCallLostWatch({ windowMs: CALL_LOST_DEFAULT_WINDOW_MS, onLost: () => { for (const cb of removed) cb('connection_lost'); } });
  const stopWatch = startCallLostMonitor({
    watch, intervalMs: SECOND,
    sample: async () => {
      const probe = await client.join.probeCall?.();
      if (!probe) return null;
      const snap = activity.snapshot();
      return { nowMs: Date.now(), hangupVisible: probe.hangupVisible, pageClosed: probe.pageClosed, roomEmpty: snap.roomEmpty === true, lastRemoteAudioAt: snap.lastHeardAt };
    },
  });

  const presence = createParticipantPresence();
  const speakerTimeline = createSpeakerTimeline();
  let endedAt: number | undefined;
  const orchestrator = createOrchestrator(inv, {
    lifecycle: { async emit(e) { events.push(e); if (e.status === 'completed' || e.status === 'failed') endedAt = Date.now(); } },
    join: { ...client.join, onRemoval(cb) { removed.add(cb); const stop = client.join.onRemoval(cb); return () => { removed.delete(cb); stop(); }; } },
    chat: client.chat, joinPath: () => client.joinPath?.() ?? 'acs', acts: noopActs(), aloneness,
    pipeline: { start: () => client.capture.start({ recording: { chunk() { /* kept nowhere */ } } as never, speakerTimeline, presence, remoteAudio: activity }), stop: () => client.capture.stop() },
    degraded: () => ({ ...speakerTimeline.snapshot(), ...presence.snapshot() }),
  });

  /** Let what is already queued run; real time, which the mocked clock does not touch. */
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((resolve) => { setImmediate(resolve); }); };
  const run = orchestrator.run();
  await settle();
  return {
    ...call, events, fallbacks, client, logs,
    get terminal() { return events.find((e) => e.status === 'completed' || e.status === 'failed'); },
    get endedAt() { return endedAt; },
    /** Let `ms` go by, doing `each` every `stepMs`, until the bot has ended. */
    async pass(ms: number, each?: () => void, stepMs = SECOND) {
      for (let gone = 0; gone < ms && endedAt === undefined; gone += stepMs) {
        each?.();
        mock.timers.tick(stepMs);
        await settle();
      }
    },
    async admit(...people: Person[]) {
      call.state('Connecting'); call.state('InLobby');
      await settle();
      call.state('Connected'); call.roster(...people);
      await settle();
    },
    async finish() {
      stopWatch();
      if (endedAt === undefined) { orchestrator.stop('stopped'); await this.pass(30 * SECOND); }
      // As index.ts ends: a close that never returns keeps the bot's process, and its pod, alive.
      let closed = false;
      const closing = client.close().then(() => { closed = true; });
      for (let i = 0; i < 60 && !closed; i++) { mock.timers.tick(SECOND); await settle(); }
      await Promise.race([Promise.all([run, closing]), settle()]);
      mock.timers.reset();
      console.log = print;
      return closed;
    },
  };
}
type Meeting = Awaited<ReturnType<typeof meeting>>;

interface Case {
  id: string;
  what: string;
  credentialStatus?: number;
  /** Why the bot does not do it yet. */
  slips?: string;
  /** The bot must also be able to exit: its client closes within a minute. */
  mustExit?: boolean;
  play(m: Meeting): Promise<boolean>;
}

const ada = (speaking = false): Person => ({ name: 'Ada', speaking });
const bob = (speaking = false): Person => ({ name: 'Bob', speaking });
const talk = (m: Meeting) => (): void => { m.roster(ada(true), bob()); m.level(0.2); };
const quiet = (m: Meeting) => (): void => { m.level(0); };
const NETWORK_LOSS = { code: 410, subCode: 3101 };
const lost = (m: Meeting): boolean => m.terminal?.removal_kind === 'connection_lost';

const deaf = (m: Meeting): boolean => m.logs.some((l) => l.includes('capture_deaf'));

async function untilLobby(m: Meeting): Promise<void> { m.state('Connecting'); m.state('InLobby'); await m.pass(5 * SECOND); }

const cases: Case[] = [
  // ---- the join ----
  {
    id: 'J1', what: 'no credential: the web client takes over', credentialStatus: 503,
    async play(m) { await m.pass(MINUTE); return m.fallbacks.length === 1 && m.events.some((e) => e.status === 'active'); },
  },
  {
    id: 'J1', what: 'the SDK refuses the join: the web client takes over',
    async play(m) { m.state('Connecting'); m.state('Disconnected', { code: 403, subCode: 1234 }); await m.pass(5 * SECOND); return m.fallbacks.length === 1 && m.events.some((e) => e.status === 'active'); },
  },
  {
    id: 'J1', what: 'stuck before the lobby: the web client takes over after a minute',
    async play(m) { m.state('Connecting'); await m.pass(70 * SECOND); return m.fallbacks.length === 1 && m.events.some((e) => e.status === 'active'); },
  },
  ...[1, 10, 30].map((after): Case => ({
    id: 'J2', what: `dropped ${after} s after admission: a lost call, not a normal end`,
    async play(m) { await m.admit(ada()); await m.pass(after * SECOND, quiet(m)); m.state('Disconnected', NETWORK_LOSS); await m.pass(5 * SECOND); return lost(m); },
  })),
  {
    id: 'J2', what: 'connection cut in the lobby and noticed 5 min after admission: a lost call',
    async play(m) { await m.admit(); await m.pass(5 * MINUTE, quiet(m)); m.state('Disconnected', NETWORK_LOSS); await m.pass(5 * SECOND); return lost(m); },
  },
  {
    id: 'J3', what: 'nobody admits the bot: a lobby timeout, and no second guest',
    async play(m) { await untilLobby(m); await m.pass(16 * MINUTE); return m.terminal?.completion_reason === 'awaiting_admission_timeout' && m.fallbacks.length === 0; },
  },
  ...[{ code: 0, subCode: 5854 }, { code: 0, subCode: 5300 }].map((end): Case => ({
    id: 'J4', what: `refused in the lobby (${end.subCode}): a refusal, and no second guest`,
    async play(m) { await untilLobby(m); m.state('Disconnected', end); await m.pass(5 * SECOND); return m.terminal?.completion_reason === 'awaiting_admission_rejected' && m.fallbacks.length === 0; },
  })),
  {
    id: 'J4', what: 'sent out of the lobby with a code nobody has mapped: no second guest',
    async play(m) { await untilLobby(m); m.state('Disconnected', { code: 0, subCode: 9999 }); await m.pass(5 * SECOND); return m.terminal !== undefined && m.fallbacks.length === 0; },
  },
  ...[4097, 5003, 7000].map((subCode): Case => ({
    id: 'J5', what: `the meeting ends while the bot waits (${subCode}): not a failed join, and no second guest`,
    async play(m) { await untilLobby(m); m.state('Disconnected', { code: 0, subCode }); await m.pass(5 * SECOND); return m.fallbacks.length === 0 && m.terminal?.completion_reason === 'awaiting_admission_timeout'; },
  })),

  // ---- the call ----
  {
    id: 'C1', what: 'the call drops mid-meeting: a lost call',
    async play(m) { await m.admit(ada(), bob()); await m.pass(10 * MINUTE, talk(m)); m.state('Disconnected', NETWORK_LOSS); await m.pass(5 * SECOND); return lost(m); },
  },
  {
    id: 'C1', what: 'the browser crashes mid-meeting: a lost call',
    async play(m) { await m.admit(ada(), bob()); await m.pass(10 * MINUTE, talk(m)); m.crash(); await m.pass(MINUTE); return lost(m); },
  },
  {
    id: 'C1', what: 'the page hangs mid-meeting: a lost call within 5 min',
    async play(m) { await m.admit(ada(), bob()); await m.pass(10 * MINUTE, talk(m)); m.hang(); await m.pass(45 * MINUTE); const late = (m.endedAt ?? Infinity) - Date.parse('2026-12-01T09:10:00Z') > 5 * MINUTE + 10 * SECOND; return lost(m) && !late; },
  },
  {
    id: 'C1', what: 'the page hangs and the bot is told to leave: it exits', mustExit: true,
    async play(m) { await m.admit(ada(), bob()); await m.pass(MINUTE, talk(m)); m.hang(); return true; },
  },
  {
    id: 'C2', what: 'the audio cannot be attached, people talk: the bot says it hears nothing',
    async play(m) {
      await m.admit(ada(), bob());
      m.fault('audio', 'getMediaStream failed');
      await m.pass(20 * MINUTE, () => { m.roster(ada(true), bob()); m.level(0); });
      m.state('Disconnected', { code: 0, subCode: 4097 });
      await m.pass(5 * SECOND);
      return deaf(m);
    },
  },
  {
    id: 'C2', what: 'the recording starts at the second try: the meeting is recorded',
    async play(m) {
      let tries = 0;
      m.answers.startCapture = () => (++tries < 2 ? { ok: false, message: 'NotSupportedError' } : { ok: true });
      await m.admit(ada(), bob());
      await m.pass(5 * MINUTE, talk(m));
      return m.terminal === undefined && tries === 2;
    },
  },
  {
    id: 'C2', what: 'the recorder stops by itself mid-meeting: a lost call',
    async play(m) { await m.admit(ada(), bob()); await m.pass(5 * MINUTE, talk(m)); m.fault('recorder', 'the recorder stopped by itself'); await m.pass(MINUTE, talk(m)); return lost(m); },
  },
  {
    id: 'C3', what: 'a long talk with quiet gaps: never taken for lost sound',
    async play(m) { let n = 0; await m.admit(ada(), bob()); await m.pass(30 * MINUTE, () => { m.roster(ada(true), bob()); m.level(++n % 20 === 0 ? 0.2 : 0); }); return m.terminal === undefined && !deaf(m); },
  },
  {
    id: 'C2', what: 'the recording cannot start: a lost call',
    async play(m) {
      m.answers.startCapture = () => ({ ok: false, message: 'NotSupportedError' });
      await m.admit(ada(), bob());
      await m.pass(20 * MINUTE, talk(m));
      m.state('Disconnected', { code: 0, subCode: 4097 });
      await m.pass(5 * SECOND);
      return lost(m);
    },
  },
  {
    id: 'C3', what: 'Teams marks a speaker for 20 min and nothing is heard, with no fault from the page: the bot says it hears nothing',
    async play(m) {
      await m.admit(ada(), bob());
      await m.pass(20 * MINUTE, () => { m.roster(ada(true), bob()); m.level(0); });
      m.state('Disconnected', { code: 0, subCode: 4097 });
      await m.pass(5 * SECOND);
      return deaf(m);
    },
  },
  {
    id: 'C4', what: '35 quiet minutes with people present, then talk: the bot is still there',
    async play(m) { await m.admit(ada(), bob()); await m.pass(MINUTE, talk(m)); await m.pass(35 * MINUTE, quiet(m)); await m.pass(10 * MINUTE, talk(m)); return m.terminal === undefined; },
  },
  {
    id: 'C4', what: 'the audio is lost for an hour while Teams still marks speakers: the silence rule does not end the meeting',
    async play(m) { await m.admit(ada(), bob()); await m.pass(MINUTE, talk(m)); await m.pass(60 * MINUTE, () => { m.roster(ada(true), bob()); m.level(0); }); return m.terminal === undefined; },
  },
  {
    id: 'C4', what: 'someone drops and rejoins within the empty-room time: the bot is still there',
    async play(m) { await m.admit(ada()); await m.pass(MINUTE, () => { m.roster(ada(true)); m.level(0.2); }); m.roster(); await m.pass(4 * MINUTE, quiet(m)); m.roster(ada()); await m.pass(10 * MINUTE, quiet(m)); return m.terminal === undefined; },
  },
  {
    id: 'C5', what: 'everyone leaves: gone after the empty-room time',
    async play(m) { await m.admit(ada()); await m.pass(MINUTE, () => { m.roster(ada(true)); m.level(0.2); }); m.roster(); await m.pass(7 * MINUTE, quiet(m)); return m.terminal?.completion_reason === 'left_alone'; },
  },
  ...[
    'Sana Notetaker', 'tl;dv', 'tldv',
    'AI N\u03bftetaker', // a Greek omicron
    'AI Note\u200btaker', // a zero-width space
  ].map((name): Case => ({
    id: 'C5', what: `only another notetaker is left (${JSON.stringify(name)}): gone after the empty-room time`,
    async play(m) { await m.admit(ada(), { name }); await m.pass(MINUTE, () => { m.roster(ada(true), { name }); m.level(0.2); }); m.roster({ name }); await m.pass(7 * MINUTE, quiet(m)); return m.terminal?.completion_reason === 'left_alone'; },
  })),
  {
    id: 'C6', what: 'the meeting has no chat: the notice fails, the recording goes on',
    async play(m) {
      m.answers.recentChat = () => ({ ok: false, code: 403, message: 'chat is disabled' });
      await m.admit(ada(), bob());
      const posted = m.client.chat.post('This meeting is recorded');
      await m.pass(5 * MINUTE, talk(m));
      return (await posted).ok === false && m.terminal === undefined && m.ran.includes('startCapture');
    },
  },
];

let failed = 0;
const slipped: string[] = [];
for (const c of cases) {
  const m = await meeting({ credentialStatus: c.credentialStatus });
  let passed = false;
  let error: unknown;
  try { passed = await c.play(m); } catch (e) { error = e; }
  const closed = await m.finish();
  if (c.mustExit) passed = passed && closed;
  const t = m.terminal;
  const seen = JSON.stringify({ status: t?.status, reason: t?.completion_reason, removal: t?.removal_kind, rule: t?.alone_rule, fallbacks: m.fallbacks, closed, ...(error ? { error: String(error) } : {}) });
  if (error || (!passed && !c.slips)) { failed++; console.log(`  FAIL  ${c.id} ${c.what} - ${seen}`); }
  else if (passed && c.slips) { failed++; console.log(`  FAIL  ${c.id} ${c.what} - passes now: remove its \`slips\` mark`); }
  else if (c.slips) { slipped.push(c.id); console.log(`  SLIPS ${c.id} ${c.what} - ${c.slips} - ${seen}`); }
  else console.log(`  ok    ${c.id} ${c.what}`);
}
console.log(`acs incident replay: ${cases.length - failed - slipped.length} handled, ${slipped.length} slip through, ${failed} failed`);
process.exit(failed ? 1 : 0);
