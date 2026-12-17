/**
 * A saved Google session for the bot (BOT_GOOGLE_SESSION): with one, a Meet bot joins signed in to
 * that Google account instead of as an anonymous guest.
 *
 * The value is a Playwright storage state (the JSON `context.storageState()` writes) as base64. A
 * person signs in to the account once in an ordinary browser and the session is exported from it;
 * Google refuses a sign-in typed into a browser a script controls. Only the cookies are used.
 *
 * It travels as an env variable because that is the one channel the runtime has to every bot it
 * spawns, on Kubernetes and Docker alike. It is a credential: nothing here logs its contents.
 *
 * This is separate from the S3-backed signed-in mode (Invocation.authenticated + userdataS3Path),
 * which restores a whole browser profile and writes it back after the meeting. A session loaded
 * here is read-only: when it expires it has to be exported again.
 */
import type { Platform } from './config.js';

export const GOOGLE_SESSION_ENV = 'BOT_GOOGLE_SESSION';

/** The platforms a Google session signs the bot in to. */
export const GOOGLE_SESSION_PLATFORMS: readonly Platform[] = ['google_meet'];

/** The cookies that carry a signed-in Google session; a state with none of them is signed out. */
const SIGN_IN_COOKIES = ['SID', '__Secure-1PSID', '__Secure-3PSID'];

/** A cookie as Playwright's storage state holds it, which is also what addCookies takes. */
export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface GoogleSession {
  cookies: SessionCookie[];
}

/**
 * The configured session cannot sign the bot in. Thrown at launch rather than joining as a guest:
 * a deployment that asked for a signed-in bot must not get an anonymous one without being told.
 */
export class GoogleSessionError extends Error {
  constructor(detail: string, size: number) {
    super(`${GOOGLE_SESSION_ENV} (${size} characters) cannot sign the bot in: ${detail}`);
    this.name = 'GoogleSessionError';
  }
}

function configured(platform: Platform, env: NodeJS.ProcessEnv): string {
  if (!GOOGLE_SESSION_PLATFORMS.includes(platform)) return '';
  return (env[GOOGLE_SESSION_ENV] || '').trim();
}

/** Whether this bot joins through the signed-in lobby because a Google session is configured. */
export function joinsSignedInToGoogle(platform: Platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return configured(platform, env) !== '';
}

/** How the browser of a bot that joins signed in is launched, where that differs from every other bot. */
export interface SignedInLaunch {
  headless: true;
  channel: 'chromium';
  uiInteractionMode: 'synthetic';
}

/**
 * The launch of a Meet bot that joins signed in, or null for every other bot, which launches as it
 * always did.
 *
 * Google cancels a saved session it sees in the bot's usual browser - headed on Xvfb, with the
 * flags that make it pass for an ordinary one - and keeps it in the same Chromium build run
 * headless with plain flags (Attend dev cluster, 2026-12-17). A headless browser has no window, so
 * the join's clicks go through the page instead of OS-level input.
 */
export function signedInMeetLaunch(platform: Platform, env: NodeJS.ProcessEnv = process.env): SignedInLaunch | null {
  if (!joinsSignedInToGoogle(platform, env)) return null;
  return { headless: true, channel: 'chromium', uiInteractionMode: 'synthetic' };
}

/** The session to load into the browser before the meeting page opens, or null when none is configured. */
export function loadGoogleSession(platform: Platform, env: NodeJS.ProcessEnv = process.env): GoogleSession | null {
  const value = configured(platform, env);
  if (!value) return null;
  let state: { cookies?: unknown };
  try {
    state = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw new GoogleSessionError('it is not a base64 Playwright storage state', value.length);
  }
  if (!state || !Array.isArray(state.cookies)) {
    throw new GoogleSessionError('it has no cookie list', value.length);
  }
  const cookies = state.cookies as SessionCookie[];
  const signedIn = cookies.some((c) => SIGN_IN_COOKIES.includes(c?.name) && String(c?.domain || '').endsWith('google.com'));
  if (!signedIn) {
    throw new GoogleSessionError(
      `it holds no Google sign-in cookie (${SIGN_IN_COOKIES.join(', ')}), so the account was not signed in when it was saved`,
      value.length,
    );
  }
  return { cookies };
}
