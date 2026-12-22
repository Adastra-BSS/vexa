/** Can this ACS resource bring a bot into a Teams meeting? One join with nothing recorded, and one verdict. */
import type { Page } from 'playwright';
import { isClientTypeBlock, isLobbyDenial, type CallEndCode } from './call-end.js';
import { openCallPage, type CallPage } from './call-page.js';
import { TOKEN_UNAVAILABLE } from './client.js';
import type { AcsCredential } from './ports.js';

export const CHECK_TIMEOUT_MS = 60_000;

export type AcsCheckVerdict = 'pass' | 'client_type_blocked' | 'refused' | 'timeout';
export interface AcsCheckResult { verdict: AcsCheckVerdict; code: number | null; subcode: number | null; detail?: string }

const refusal = (end: CallEndCode, detail?: string): AcsCheckResult => ({
  verdict: isClientTypeBlock(end) && !isLobbyDenial(end) ? 'client_type_blocked' : 'refused',
  code: end.code ?? null, subcode: end.subCode ?? null, ...(detail ? { detail } : {}),
});

/** Reaching the lobby is enough: Teams has then accepted the kind of client the bot is. Never rejects. */
export async function checkAcsJoin(options: {
  page: Page; meetingUrl: string; botName: string; fetchCredential: () => Promise<AcsCredential>; timeoutMs?: number;
}): Promise<AcsCheckResult> {
  let callPage: CallPage | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let credential: AcsCredential;
  try {
    credential = await options.fetchCredential();
  } catch (e) {
    return refusal({}, `${TOKEN_UNAVAILABLE}: ${String((e as Error)?.message ?? e)}`);
  }
  try {
    return await new Promise<AcsCheckResult>((resolve, reject) => {
      timer = setTimeout(() => resolve({ verdict: 'timeout', code: null, subcode: null }), options.timeoutMs ?? CHECK_TIMEOUT_MS);
      openCallPage(options.page, (event) => {
        if (event.type !== 'state') return;
        if (event.state === 'InLobby' || event.state === 'Connected') resolve({ verdict: 'pass', code: null, subcode: null });
        else if (event.state === 'Disconnected') resolve(refusal(event));
      }).then(async (opened) => {
        callPage = opened;
        const started = await opened.run('join', { token: credential.token, meetingLink: options.meetingUrl, displayName: options.botName });
        if (!started.ok) resolve(refusal(started, started.message));
      }).catch(reject);
    });
  } catch (e) {
    return refusal({}, String((e as Error)?.message ?? e).slice(0, 300));
  } finally {
    clearTimeout(timer);
    await callPage?.run('hangUp', {}).catch(() => { /* the verdict is in; the page goes with the browser */ });
  }
}
