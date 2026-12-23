/**
 * L2 - the hand-over from the ACS client to the web client: when it happens, when it must not, and what the
 * orchestrator and the control plane see of it. Both clients are fakes.
 * Run: npx tsx src/web-client-fallback.test.ts
 */
import type { Invocation } from './config.js';
import type { BotStatus, LifecycleEvent } from './contracts.js';
import type { MeetingClient } from './meeting-client.js';
import { createOrchestrator } from './orchestrator.js';
import type { JoinResult } from './ports.js';
import { noopActs, noopAloneness } from './test-doubles.js';
import { withWebClientFallback } from './web-client-fallback.js';

let failed = 0;
const check = (name: string, cond: boolean, detail: unknown = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` - ${JSON.stringify(detail)}`}`);
  if (!cond) failed++;
};

const inv = { platform: 'teams', meetingUrl: 'https://teams.example/m', botName: 'Notetaker', redisUrl: 'redis://r', connectionId: 'sess', nativeMeetingId: 'n', meeting_id: 7 } as Invocation;
type Join = (report: (s: BotStatus) => void | Promise<void>) => Promise<JoinResult>;

function fakeClient(name: string, calls: string[], join: Join, seat?: number): MeetingClient {
  const say = (what: string) => { calls.push(`${name}:${what}`); };
  return {
    join: {
      async join(report) { say('join'); return join(report); },
      onRemoval() { say('watch'); return () => { /* */ }; },
      async probeCall() { return { hangupVisible: name === 'web', pageClosed: false }; },
      async leave() { say('leave'); }, async withdraw() { say('withdraw'); },
    },
    chat: { async post() { say('post'); return { ok: true }; }, async listen() { return { ok: true }; }, stop() { say('chat-stop'); } },
    capture: { async start() { say('capture'); }, async stop() { say('capture-stop'); } },
    ...(seat === undefined ? {} : { seatSeconds: () => seat }),
    async close() { say('close'); },
  };
}

/** One meeting through the orchestrator; it is stopped as soon as the bot is in. */
async function meeting(acsJoin: Join | Error, webJoin: Join | Error, stopAt?: (stop: () => void) => void) {
  const calls: string[] = [];
  const fallbacks: string[] = [];
  const events: LifecycleEvent[] = [];
  const build = (name: string, join: Join | Error, seat?: number) => async () => {
    if (join instanceof Error) throw join;
    calls.push(`${name}:build`);
    return fakeClient(name, calls, join, seat);
  };
  const client = await withWebClientFallback({ acs: build('acs', acsJoin, 12), webClient: build('web', webJoin), onFallback: (reason, stage) => fallbacks.push(`${stage}: ${reason}`) });
  const orchestrator = createOrchestrator(inv, {
    lifecycle: { async emit(e) { events.push(e); if (e.status === 'active') setTimeout(() => orchestrator.stop('stopped'), 5); } },
    join: client.join, chat: client.chat, joinPath: client.joinPath,
    pipeline: { start: () => client.capture.start({} as never), stop: () => client.capture.stop() },
    acts: noopActs(), aloneness: noopAloneness(), degraded: () => ({ acs_seat_s: client.seatSeconds?.() }),
  });
  stopAt?.(() => orchestrator.stop('stopped'));
  await orchestrator.run();
  await client.close();
  return { calls, fallbacks, client, statuses: events.map((e) => e.status).join(), terminal: events[events.length - 1] };
}

const admit: Join = async (report) => { await report('awaiting_admission'); await report('active'); return { outcome: 'admitted' }; };
const lose = (reason: string, ...reached: BotStatus[]): Join => async (report) => { for (const s of reached) await report(s); return { outcome: 'error', reason, clientFailed: true }; };

async function main(): Promise<void> {
  {
    const m = await meeting(admit, admit);
    check('acs admitted: the web client is never built', !m.calls.some((c) => c.startsWith('web')) && m.fallbacks.length === 0 && m.terminal.join_path === 'acs', m);
  }
  {
    const m = await meeting(lose('acs_token_unavailable: 503'), admit);
    check('no token: the web client joins and the meeting completes', m.terminal.status === 'completed' && m.terminal.join_path === 'web_client', m.terminal);
    check('the ACS client is closed before the web client is built', m.calls.slice(0, 5).join() === 'acs:build,acs:join,acs:close,web:build,web:join', m.calls);
    check('everything after the hand-over runs on the web client', m.calls.slice(5).every((c) => c.startsWith('web:')) && ['web:capture', 'web:watch', 'web:leave', 'web:chat-stop', 'web:close'].every((c) => m.calls.includes(c)), m.calls);
    check('the hand-over is told with its reason', m.fallbacks.join() === 'joining: acs_token_unavailable: 503', m.fallbacks);
    check('billed time of the first client is kept', m.terminal.acs_seat_s === 12, m.terminal);
  }
  {
    const m = await meeting(lose('lost', 'awaiting_admission', 'needs_help'), admit);
    check('lost in the lobby: the lifecycle never goes back', m.statuses === 'joining,awaiting_admission,needs_help,active,completed' && m.fallbacks[0].startsWith('lobby'), [m.statuses, m.fallbacks]);
  }
  for (const [name, verdict] of [['refused', { outcome: 'rejected', reason: 'denied' }], ['lobby ran out', { outcome: 'timeout' }], ['meeting over', { outcome: 'error', reason: '404' }]] as Array<[string, JoinResult]>) {
    const m = await meeting(async () => verdict, admit);
    check(`${name}: no second attempt`, m.fallbacks.length === 0 && !m.calls.some((c) => c.startsWith('web')) && m.terminal.status === 'failed' && m.terminal.join_path === 'acs', m);
  }
  {
    const m = await meeting(new Error('no chromium'), admit);
    check('the ACS client cannot be built: straight to the web client', m.terminal.status === 'completed' && m.fallbacks.join() === 'joining: no chromium' && m.calls[0] === 'web:build', m);
  }
  {
    const m = await meeting(lose('first'), new Error('no display'));
    check('the web client cannot be built: one failed end with both causes', m.terminal.status === 'failed' && m.terminal.reason === 'first; the web client failed too: no display', m.terminal);
  }
  {
    const m = await meeting(lose('first'), async () => ({ outcome: 'rejected', reason: 'denied' }));
    check('the web client is refused: that is the answer', m.terminal.completion_reason === 'awaiting_admission_rejected' && m.terminal.reason === 'denied', m.terminal);
  }
  {
    let release!: () => void;
    const m = await meeting(async () => { await new Promise<void>((resolve) => { release = resolve; }); return { outcome: 'error', reason: 'gone', clientFailed: true }; }, admit,
      (stop) => { setTimeout(() => { stop(); setTimeout(() => release(), 5); }, 5); });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    check('stopped while joining: no web client comes after it', m.terminal.completion_reason === 'stopped' && m.calls.includes('acs:withdraw') && !m.calls.some((c) => c.startsWith('web')), m.calls);
  }
  {
    // Stopped in the gap between the two clients: the web client is built but never asks to come in.
    const calls: string[] = [];
    let built!: () => void;
    const client = await withWebClientFallback({
      acs: async () => fakeClient('acs', calls, lose('gone')),
      webClient: () => new Promise((resolve) => { built = () => resolve(fakeClient('web', calls, admit)); }),
      onFallback: () => { /* */ },
    });
    const joined = client.join.join(() => { /* */ });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    check('between the clients there is no call to probe', await client.join.probeCall?.() === null);
    await client.join.withdraw('stopped');
    built();
    await joined;
    await client.close();
    check('withdrawn between the clients: the web client is closed unused', !calls.includes('web:join') && calls.includes('web:close'), calls);
  }
}

main().then(() => {
  console.log(failed ? `web client fallback: ${failed} check(s) FAILED` : 'web client fallback: all checks passed');
  process.exit(failed ? 1 : 0);
});
