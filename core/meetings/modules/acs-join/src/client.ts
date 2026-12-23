/**
 * One Teams meeting over ACS, as the bot's meeting client: the join through the lobby, the end of the
 * call and what it means, and the capture and chat that run in between.
 */
import { isBotDisplayName } from '@vexa/teams-capture';
import type { Page } from 'playwright';
import { AUDIBLE_PEAK, createAcsCapture } from './capture.js';
import { createAcsChat } from './chat.js';
import { describeEnd, isClientFailure, isLobbyDenial, removalKind, type CallEndCode } from './call-end.js';
import { openCallPage, type CallPage } from './call-page.js';
import { MeetingClosedError, type AcsCredential, type AcsMeetingClient, type JoinResult, type Log, type RemovalKind } from './ports.js';
import type { PageEvent } from './protocol.js';

/** How long the SDK may take to reach the lobby or the meeting. */
export const CONNECT_TIMEOUT_MS = 60_000;
const NEEDS_HELP_AT = 0.8;
export const TOKEN_UNAVAILABLE = 'acs_token_unavailable';
export const JOIN_REFUSED = 'acs_join_refused';

export interface AcsMeetingClientOptions {
  /** A page of a headless chromium (browser.ts) that nothing else uses. */
  page: Page;
  meetingUrl: string;
  botName: string;
  /** How long the bot waits in the lobby. */
  lobbyTimeoutMs: number;
  /** Called once per join. It does its own retrying: a rejection ends the join. */
  fetchCredential: () => Promise<AcsCredential>;
  log: Log;
  /** The recording sink's key for this meeting. */
  recordingKey: string;
  recordingTimesliceMs: number;
  /** A PNG as base64 to show as the bot's camera; without it the bot has none. */
  picture?: string;
  /** A chat text of the bot, as the html to post. */
  renderHtml: (text: string) => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function createAcsMeetingClient(options: AcsMeetingClientOptions): AcsMeetingClient {
  const { page, log } = options;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); }));

  let callPage: CallPage | undefined;
  let credential: AcsCredential | undefined;
  let state = 'None';
  let seatFrom: number | undefined;
  let seatTo: number | undefined;
  let leaving = false;
  let ended = false;
  let removal: { kind: RemovalKind } | undefined;
  const removalListeners = new Set<(kind?: RemovalKind) => void>();
  let onJoinState: ((state: string, end: CallEndCode) => void) | undefined;
  let emptySince: number | undefined;
  let lastHeardAt: number | undefined;

  const inCall = () => (callPage && !ended && !page.isClosed() ? callPage : undefined);
  const capture = createAcsCapture({
    // The recorder outlives the call: its last seconds are still in the page when the call has ended.
    page: () => (page.isClosed() ? undefined : callPage),
    recordingKey: options.recordingKey, timesliceMs: options.recordingTimesliceMs, log, now,
  });
  const chat = createAcsChat({
    call: () => { const current = inCall(); return current && credential ? { page: current, credential } : undefined; },
    botName: options.botName, renderHtml: options.renderHtml, now, sleep,
  });

  function onState(next: string, at: number, end: CallEndCode): void {
    if (ended) return;
    state = next;
    log('call_state', { state: next, at: new Date(at).toISOString() });
    if (next === 'Connecting') seatFrom ??= at;
    if (next === 'Disconnecting' || next === 'Disconnected') seatTo ??= at;
    if (next === 'Disconnected') onEnd(end, at);
    onJoinState?.(next, end);
  }

  function onEnd(end: CallEndCode, at: number): void {
    ended = true;
    seatTo ??= at;
    const admitted = onJoinState === undefined;
    const kind = leaving ? 'left' : admitted ? removalKind(end, { emptySince, lastHeardAt, now: at }) : 'not_admitted';
    log('call_ended', { code: end.code ?? null, subcode: end.subCode ?? null, kind });
    if (kind === 'left' || kind === 'not_admitted') return;
    removal = { kind };
    for (const listener of removalListeners) listener(kind);
  }

  function onEvent(event: PageEvent): void {
    if (event.type === 'state') { onState(event.state, event.at, { code: event.code, subCode: event.subCode }); return; }
    if (event.type === 'fault') { log('call_fault', { stage: event.stage, reason: event.message }); return; }
    // The SDK empties the list as the call goes; that says nothing about who was in the meeting.
    if (event.type === 'roster' && (ended || state === 'Disconnecting')) return;
    if (event.type === 'roster') {
      const someone = event.participants.some((p) => !p.name || !isBotDisplayName(p.name));
      emptySince = someone ? undefined : emptySince ?? event.at;
      if (event.participants.some((p) => p.speaking)) lastHeardAt = event.at;
    }
    if (event.type === 'level' && event.peak > AUDIBLE_PEAK) lastHeardAt = event.at;
    capture.observe(event);
    chat.observe(event);
  }

  /** A page that is gone took the call with it, without an event from the SDK. */
  const onPageGone = (): void => { if (seatFrom !== undefined || onJoinState) onState('Disconnected', now(), {}); };
  page.on('crash', onPageGone);
  page.on('close', onPageGone);

  /** Only once admitted, and never waited for: a meeting that takes no video still gets its bot. */
  async function showPicture(png: string): Promise<void> {
    const result = await inCall()?.run('showPicture', { png }).catch((e: Error) => ({ ok: false as const, message: e.message }));
    if (result?.ok) log('camera_on', {});
    else if (result && !ended && !leaving) log('call_fault', { stage: 'camera', reason: result.message });
  }

  async function hangUp(): Promise<void> {
    leaving = true;
    await inCall()?.run('hangUp', {}).catch(() => { /* a page that is gone has no call to end */ });
  }

  /** Wait for the SDK's verdict on the join, or for the lobby budget to run out. */
  function awaitAdmission(report: Parameters<AcsMeetingClient['join']['join']>[0]): { verdict: Promise<JoinResult>; settle: (result: JoinResult) => void } {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const after = (ms: number, run: () => void) => { timers.add(setTimeout(run, ms)); };
    const clear = () => { timers.forEach(clearTimeout); timers.clear(); };
    let settle!: (result: JoinResult) => void;
    const verdict = new Promise<JoinResult>((resolve) => {
      settle = (result) => { clear(); onJoinState = undefined; resolve(result); };
    });
    let lobby = false;
    after(CONNECT_TIMEOUT_MS, () => {
      settle({ outcome: 'error', clientFailed: true, reason: `${JOIN_REFUSED}: neither the lobby nor the meeting was reached in ${CONNECT_TIMEOUT_MS / 1000} s` });
      void hangUp();
    });
    onJoinState = (next, end) => {
      if (next === 'InLobby' && !lobby) {
        lobby = true;
        clear();
        void report('awaiting_admission');
        after(options.lobbyTimeoutMs * NEEDS_HELP_AT, () => { void report('needs_help'); });
        after(options.lobbyTimeoutMs, () => {
          settle({ outcome: 'timeout', reason: `not admitted from the lobby within ${Math.round(options.lobbyTimeoutMs / 1000)} s` });
          void hangUp();
        });
      } else if (next === 'Connected') {
        settle({ outcome: 'admitted' });
      } else if (next === 'Disconnected') {
        settle(lobby && isLobbyDenial(end)
          ? { outcome: 'rejected', reason: `denied in the lobby: ${describeEnd(end)}` }
          : { outcome: 'error', reason: `${JOIN_REFUSED}: ${describeEnd(end)}`, ...(!leaving && isClientFailure(end, lobby) ? { clientFailed: true as const } : {}) });
      }
    };
    return { verdict, settle };
  }

  return {
    join: {
      async join(report) {
        try {
          credential = await options.fetchCredential();
        } catch (e) {
          return { outcome: 'error', reason: `${TOKEN_UNAVAILABLE}: ${String((e as Error)?.message ?? e)}`, ...(e instanceof MeetingClosedError ? {} : { clientFailed: true as const }) };
        }
        // Withdrawn while the credential was on its way: the bot no longer wants in.
        if (leaving) return { outcome: 'error', reason: 'withdrawn before the join' };
        const { verdict, settle } = awaitAdmission(report);
        try {
          callPage = await openCallPage(page, onEvent);
          const started = await callPage.run('join', { token: credential.token, meetingLink: options.meetingUrl, displayName: options.botName });
          if (!started.ok) settle({ outcome: 'error', clientFailed: true, reason: `${JOIN_REFUSED}: ${describeEnd(started)} ${started.message}` });
        } catch (e) {
          settle({ outcome: 'error', ...(leaving ? {} : { clientFailed: true as const }), reason: `${JOIN_REFUSED}: ${String((e as Error)?.message ?? e)}` });
        }
        const result = await verdict;
        if (result.outcome === 'admitted') {
          if (options.picture) void showPicture(options.picture);
          await report('active');
        }
        return result;
      },
      onRemoval(cb) {
        // A call that ended while the capture was still starting has nobody else to tell.
        if (removal) { const { kind } = removal; queueMicrotask(() => cb(kind)); }
        removalListeners.add(cb);
        return () => { removalListeners.delete(cb); };
      },
      async probeCall() { return { hangupVisible: state === 'Connected', pageClosed: page.isClosed() }; },
      leave: hangUp,
      async withdraw() {
        await hangUp();
        await page.close().catch(() => { /* already closed */ });
      },
    },
    chat: { post: chat.post, listen: chat.listen, stop: chat.stop },
    capture: { start: capture.start, stop: capture.stop },
    seatSeconds() {
      if (seatFrom === undefined) return undefined;
      return Math.max(0, Math.round(((seatTo ?? now()) - seatFrom) / 1000));
    },
    async close() {
      chat.stop();
      await capture.stop();
      await hangUp();
    },
  };
}
