/**
 * L2 - the bot's side of the ACS meeting client: what it refuses, how it gets its credential, when it
 * joins, and one whole meeting through the orchestrator. The ACS client itself is a fake here; its own
 * behaviour is tested in @vexa/acs-join. Run: npx tsx src/acs-client.test.ts
 */
import { readFileSync } from 'node:fs';
import { ACS_CHROMIUM_ENV, acsRefusal, createAcsClient, fetchAcsCredential, runAcsCheck, type AcsParts } from './acs-client.js';
import type { Invocation } from './config.js';
import type { LifecycleEvent } from './contracts.js';
import { JOIN_NOT_BEFORE_ENV } from './join-hold.js';
import { DEFAULT_LOGO_CAMERA_IMAGE } from './logo-camera.js';
import { createOrchestrator } from './orchestrator.js';
import { noopActs, noopAloneness } from './test-doubles.js';

let failed = 0;
const check = (name: string, cond: boolean, detail: unknown = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` - ${JSON.stringify(detail)}`}`);
  if (!cond) failed++;
};

const inv = (over: Partial<Invocation> = {}): Invocation => ({
  platform: 'teams', meetingUrl: 'https://teams.example/m', botName: 'Notetaker', redisUrl: 'redis://r:6379', connectionId: 'sess',
  nativeMeetingId: 'native', meeting_id: 7, token: 'meeting-token', transcribeEnabled: false, recordingEnabled: true,
  meetingApiCallbackUrl: 'http://meeting-api:8080/internal/bots/callback', automaticLeave: { waitingRoomTimeout: 900_000 }, ...over,
} as Invocation);

/** meeting-api answering one status after another; the last one repeats. */
function meetingApi(...statuses: Array<number | 'down'>) {
  const requests: Array<{ url: string; authorization?: string }> = [];
  let clock = 0;
  return {
    requests,
    elapsed: () => clock,
    parts: {
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      fetch: (async (url: URL, init: { headers: Record<string, string> }) => {
        const status = statuses[Math.min(requests.length, statuses.length - 1)];
        requests.push({ url: String(url), authorization: init.headers.authorization });
        if (status === 'down') throw new Error('ECONNREFUSED');
        return new Response(status === 200 ? JSON.stringify({ token: 'acs', user_id: '8:acs:x', endpoint: 'https://acs.example', expires_on: '2026-01-02' }) : '{}', { status });
      }) as unknown as typeof fetch,
    },
  };
}
const messageOf = (run: Promise<unknown>) => run.then(() => '', (e: Error) => e.message);

async function main(): Promise<void> {
  // What this path cannot do ends the bot before a browser is launched.
  check('refusal: an audio recording is fine', acsRefusal(inv(), {}) === undefined);
  check('refusal: video', acsRefusal(inv(), { RECORD_VIDEO: 'true' })?.includes('video') === true);
  check('refusal: in-call transcription', acsRefusal(inv({ transcribeEnabled: true, transcriptionServiceUrl: 'http://stt' }), {})?.includes('transcription') === true);
  check('refusal: nowhere to get a credential', acsRefusal(inv({ meetingApiCallbackUrl: undefined }), {})?.includes('meetingApiCallbackUrl') === true);
  {
    let launched = false;
    const error = await messageOf(createAcsClient(inv(), { RECORD_VIDEO: 'true' }, { launch: async () => { launched = true; throw new Error('launched'); } }));
    check('refusal: nothing is launched', error.startsWith('acs_unsupported') && !launched, error);
  }

  // The credential.
  {
    const api = meetingApi(200);
    const credential = await fetchAcsCredential(inv(), api.parts);
    check('credential: asked for with the meeting token', JSON.stringify(api.requests) === JSON.stringify([{ url: 'http://meeting-api:8080/internal/bots/acs-credential', authorization: 'Bearer meeting-token' }]), api.requests);
    check('credential: read', credential.token === 'acs' && credential.userId === '8:acs:x' && credential.endpoint === 'https://acs.example', credential);
  }
  {
    const api = meetingApi('down', 503, 200);
    await fetchAcsCredential(inv(), api.parts);
    check('credential: an outage is retried', api.requests.length === 3, api.requests);
  }
  for (const status of [401, 404]) {
    const api = meetingApi(status);
    const error = await messageOf(fetchAcsCredential(inv(), api.parts));
    check(`credential: ${status} is final`, api.requests.length === 1 && error === `meeting-api answered ${status}`, error);
  }
  {
    const api = meetingApi(503);
    const error = await messageOf(fetchAcsCredential(inv(), api.parts));
    check('credential: given up within 30 s, with the cause', api.elapsed() <= 30_000 && api.requests.length > 3 && error === 'meeting-api answered 503', [api.elapsed(), error]);
  }

  // One meeting through the orchestrator.
  {
    const calls: string[] = [];
    let options: Parameters<AcsParts['create']>[0] | undefined;
    const parts: Partial<AcsParts> = {
      launch: async (o) => { calls.push(`launch:${o?.executablePath}`); return { page: {} as never, close: async () => { calls.push('browser-close'); } }; },
      create: (o) => {
        options = o;
        return {
          join: {
            async join(report) { calls.push('join'); await report('awaiting_admission'); return { outcome: 'admitted' }; },
            onRemoval: () => () => { /* */ }, async probeCall() { return { hangupVisible: true, pageClosed: false }; },
            async leave() { calls.push('leave'); }, async withdraw() { calls.push('withdraw'); },
          },
          chat: { async post() { return { ok: true, format: 'html' }; }, async listen() { return { ok: true }; }, stop() { /* */ } },
          capture: { async start() { calls.push('capture'); }, async stop() { calls.push('capture-stop'); } },
          seatSeconds: () => 900,
          async close() { calls.push('client-close'); },
        };
      },
    };
    const joinAt = Date.now() + 300;
    const client = await createAcsClient(inv(), { [ACS_CHROMIUM_ENV]: '/opt/chromium', [JOIN_NOT_BEFORE_ENV]: new Date(joinAt).toISOString(), BOT_LOGO_CAMERA: 'true' }, parts);
    let joinedAt = 0;
    const events: LifecycleEvent[] = [];
    const orchestrator = createOrchestrator(inv(), {
      lifecycle: { async emit(e) { events.push(e); if (e.status === 'awaiting_admission') joinedAt = Date.now(); if (e.status === 'active') setTimeout(() => orchestrator.stop('stopped'), 5); } },
      join: client.join, chat: client.chat, joinPath: () => 'acs',
      pipeline: { start: () => client.capture.start({} as never), stop: () => client.capture.stop() },
      acts: noopActs(), aloneness: noopAloneness(),
      degraded: () => ({ acs_seat_s: client.seatSeconds?.() }),
    });
    await orchestrator.run();
    await client.close();
    const terminal = events[events.length - 1];
    check('meeting: joined on ACS and ended normally', terminal.status === 'completed' && terminal.join_path === 'acs' && terminal.acs_seat_s === 900, terminal);
    check('meeting: held until the join time', joinedAt >= joinAt - 5, [joinedAt, joinAt]);
    check('meeting: the order of a stay', calls.join() === 'launch:/opt/chromium,join,capture,capture-stop,leave,client-close,browser-close', calls);
    check('meeting: name, lobby budget and recording key', options?.botName === 'Notetaker' && options.lobbyTimeoutMs === 900_000 && options.recordingKey === 'teams/native' && options.recordingTimesliceMs === 15_000, options);
    check('meeting: the logo is its picture', options?.picture === readFileSync(DEFAULT_LOGO_CAMERA_IMAGE).toString('base64'));
    await createAcsClient(inv(), {}, parts);
    check('meeting: no picture with the logo camera off', options?.picture === undefined);
    check('meeting: chat texts become html', options?.renderHtml('a\nb').includes('<') === true, options?.renderHtml('a\nb'));
  }

  {
    // A page that hangs: the hang-up is never answered, and the browser is closed all the same.
    let browserClosed = false;
    const client = await createAcsClient(inv(), {}, {
      launch: async () => ({ page: {} as never, close: async () => { browserClosed = true; } }),
      create: () => ({ join: {}, close: () => new Promise<void>(() => { /* never */ }) }) as never,
      sleep: async () => { /* the budget is over at once */ },
    });
    await client.close();
    check('close: a hung page does not keep the browser open', browserClosed);
  }

  // The check prints exactly one line, which is what the deploy reads.
  {
    const lines: string[] = [];
    const log = console.log;
    let closed = false;
    console.log = (line: string) => { lines.push(line); };
    try {
      await runAcsCheck(inv(), {}, { launch: async () => ({ page: {} as never, close: async () => { closed = true; } }), check: async () => ({ verdict: 'pass', code: null, subcode: null }) });
    } finally { console.log = log; }
    check('check: one line with the verdict, and the browser is closed', lines.length === 1 && lines[0] === '{"verdict":"pass","code":null,"subcode":null}' && closed, lines);
  }
}

main().then(() => {
  console.log(failed ? `acs client: ${failed} check(s) FAILED` : 'acs client: all checks passed');
  process.exit(failed ? 1 : 0);
});
