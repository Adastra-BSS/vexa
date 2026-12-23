/**
 * The Teams meeting client over Azure Communication Services: the bot's side of @vexa/acs-join. It decides
 * what this client refuses to do, gets the bot's credential from meeting-api, and holds the join until
 * its time.
 */
import { checkAcsJoin, createAcsMeetingClient, launchCallBrowser, MeetingClosedError, type AcsCheckResult, type AcsCredential } from '@vexa/acs-join';
import { renderChatText } from '@vexa/join';
import type { Invocation } from './config.js';
import { holdUntilJoinTime, JOIN_NOT_BEFORE_ENV } from './join-hold.js';
import { loadLogoPicture } from './logo-camera.js';
import type { MeetingClient } from './meeting-client.js';
import { botEvent } from './telemetry.js';

/** The chromium the call page runs in; unset is the one playwright brings. */
export const ACS_CHROMIUM_ENV = 'BOT_ACS_CHROMIUM_PATH';
const DEFAULT_LOBBY_TIMEOUT_MS = 300_000;
const DEFAULT_TIMESLICE_MS = 15_000;
/** The credential is asked for within the lead the bot has before the meeting starts. */
const CREDENTIAL_BUDGET_MS = 30_000;
const CREDENTIAL_ATTEMPT_MS = 10_000;
/** A call page that hangs never answers its hang-up; closing its browser ends the call as well. */
const CLOSE_BUDGET_MS = 10_000;

export interface AcsParts {
  launch: typeof launchCallBrowser;
  create: typeof createAcsMeetingClient;
  check: typeof checkAcsJoin;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const acsParts: AcsParts = {
  launch: launchCallBrowser,
  create: createAcsMeetingClient,
  check: checkAcsJoin,
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: Date.now,
};

/** What this client cannot do for the meeting as it was asked for, or undefined. */
export function acsRefusal(inv: Invocation, env: NodeJS.ProcessEnv): string | undefined {
  if (!inv.meetingApiCallbackUrl) return 'acs_unsupported: no meetingApiCallbackUrl to get a credential from';
  if (inv.recordingEnabled && env.RECORD_VIDEO === 'true') return 'acs_unsupported: video recording';
  if (inv.transcribeEnabled !== false && inv.transcriptionServiceUrl) return 'acs_unsupported: in-call transcription';
  return undefined;
}

/** Ask meeting-api for the credential, retrying until the budget is spent. An answer that a retry cannot
 *  change - the meeting is over, the token is not accepted - ends it at once. */
export async function fetchAcsCredential(inv: Invocation, { fetch, sleep, now }: Pick<AcsParts, 'fetch' | 'sleep' | 'now'> = acsParts): Promise<AcsCredential> {
  const url = new URL('/internal/bots/acs-credential', inv.meetingApiCallbackUrl);
  const deadline = now() + CREDENTIAL_BUDGET_MS;
  for (let wait = 1_000; ; wait *= 2) {
    let cause: string;
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${inv.token ?? ''}` }, signal: AbortSignal.timeout(CREDENTIAL_ATTEMPT_MS) });
      if (response.ok) {
        const body = await response.json() as { token: string; user_id: string; endpoint: string; expires_on: string };
        return { token: body.token, userId: body.user_id, endpoint: body.endpoint, expiresOn: body.expires_on };
      }
      cause = `meeting-api answered ${response.status}`;
      if (response.status === 404) throw new MeetingClosedError(cause);
      if (response.status === 401) throw new CredentialRefused(cause);
    } catch (e) {
      if (e instanceof CredentialRefused || e instanceof MeetingClosedError) throw e;
      cause = `meeting-api not reached: ${String((e as Error)?.message ?? e)}`;
    }
    if (now() + wait > deadline) throw new Error(cause);
    await sleep(wait);
  }
}

class CredentialRefused extends Error {}

const timeslice = (env: NodeJS.ProcessEnv): number => {
  const value = Number(env.VEXA_RECORDING_TIMESLICE_MS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_TIMESLICE_MS;
};

export async function createAcsClient(inv: Invocation, env: NodeJS.ProcessEnv, over: Partial<AcsParts> = {}): Promise<MeetingClient> {
  const parts = { ...acsParts, ...over };
  const refusal = acsRefusal(inv, env);
  if (refusal) throw new Error(refusal);
  const browser = await parts.launch({ executablePath: env[ACS_CHROMIUM_ENV] });
  const client = parts.create({
    page: browser.page,
    meetingUrl: inv.meetingUrl ?? '',
    botName: inv.botName,
    lobbyTimeoutMs: inv.automaticLeave?.waitingRoomTimeout ?? DEFAULT_LOBBY_TIMEOUT_MS,
    fetchCredential: () => fetchAcsCredential(inv, parts),
    log: (event, fields) => botEvent(event, { meeting_id: inv.meeting_id, ...fields }),
    recordingKey: `${inv.platform}/${inv.nativeMeetingId ?? inv.connectionId ?? 'session'}`,
    recordingTimesliceMs: timeslice(env),
    picture: loadLogoPicture(inv.platform, env)?.toString('base64'),
    renderHtml: (text) => renderChatText(text).html,
  });
  return {
    ...client,
    join: {
      ...client.join,
      // Before the credential, not after: its token lives for a day from the moment it is issued.
      async join(report) {
        await holdUntilJoinTime(env[JOIN_NOT_BEFORE_ENV]);
        return client.join.join(report);
      },
    },
    async close() {
      await Promise.race([client.close().catch(() => { /* the browser goes next */ }), parts.sleep(CLOSE_BUDGET_MS)]);
      await browser.close().catch(() => { /* best-effort */ });
    },
  };
}

/** BOT_MODE=acs_check: join the invocation's meeting, record nothing, and print one line with the verdict. */
export async function runAcsCheck(inv: Invocation, env: NodeJS.ProcessEnv, over: Partial<AcsParts> = {}): Promise<AcsCheckResult> {
  const parts = { ...acsParts, ...over };
  const browser = await parts.launch({ executablePath: env[ACS_CHROMIUM_ENV] });
  try {
    const result = await parts.check({
      page: browser.page, meetingUrl: inv.meetingUrl ?? '', botName: inv.botName, fetchCredential: () => fetchAcsCredential(inv, parts),
    });
    console.log(JSON.stringify(result));
    return result;
  } finally {
    await browser.close().catch(() => { /* best-effort */ });
  }
}
