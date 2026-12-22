/**
 * What the page says while the bot waits: in the lobby for a field or button, and after the knock
 * to be admitted.
 *
 * Meet can drop a guest's request to join without telling the page: the lobby text stays up, the
 * host is shown no knock, and the admission wait looks exactly like a host who has not answered.
 * The lobby can likewise stay on the meeting link without ever showing its name field. The only
 * trace is on the page itself, so the waits say in the log at set moments which of Meet's known
 * texts the page shows.
 *
 * The page's text itself is never written: a lobby names the account the bot joins as and the
 * people already in the call, and a log outlives the meeting. A page whose text is not among the
 * known ones shows as a character count with no marks, which says "something new" without saying
 * what; the screenshots taken beside these lines hold the rest.
 * Diagnostic only: nothing here decides whether the bot is waiting, in or refused.
 */

/** The first line waits for the knock to have been sent and answered or dropped. */
export const WAITING_PAGE_FIRST_LOG_MS = 10_000;
export const WAITING_PAGE_LOG_EVERY_MS = 60_000;
/**
 * The texts Meet is known to show at its door, in the order they are reported: the green room,
 * the two lobbies, the wait to be let in, the refusal and the pages a refused bot is sent to.
 */
export const MEET_PAGE_MARKS = [
  "Getting ready",
  "You'll be able to join in just a moment",
  "Ready to join?",
  "What's your name",
  "Continue as guest",
  "Sign in with Google",
  "Or sign in to join",
  "Join now",
  "Ask to join",
  "Switch here",
  "Joining as",
  "Asking to be let in",
  "You'll join the call when someone lets you in",
  "You can't join this video call",
  "Return to home screen",
  "Returning to home screen",
  "OK, got it",
];

const EMAIL_ADDRESS = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** The known texts the page shows. */
export function pageMarks(bodyText: string): string[] {
  return MEET_PAGE_MARKS.filter((mark) => bodyText.includes(mark));
}

/** Whether a line is due `elapsedMs` into the wait, given when the last one was written (null: none yet). */
export function waitingPageLogDue(elapsedMs: number, lastLoggedMs: number | null): boolean {
  if (lastLoggedMs === null) return elapsedMs >= WAITING_PAGE_FIRST_LOG_MS;
  return elapsedMs - lastLoggedMs >= WAITING_PAGE_LOG_EVERY_MS;
}

/**
 * What a log line says of the page: its known texts, how much text it holds in all, and whether
 * it shows an account (a signed-in lobby prints the address it joins as).
 */
function pageFactsForLog(bodyText: string): string {
  const marks = pageMarks(bodyText);
  const account = EMAIL_ADDRESS.test(bodyText) ? "shown" : "no";
  return `marks="${marks.join(" | ") || "(none)"}" chars=${bodyText.trim().length} account=${account}`;
}

/** One log line: how long the bot has waited to be admitted, where the page is, and what it shows. */
export function describeWaitingPage(url: string, bodyText: string, elapsedMs: number): string {
  return `[waiting-page] ${Math.round(elapsedMs / 1000)}s url=${url} ${pageFactsForLog(bodyText)}`;
}

/** The same for the lobby, before the knock: `label` is the field or button the bot is waiting for. */
export function describeLobbyPage(label: string, url: string, bodyText: string, elapsedMs: number): string {
  return `[lobby-page] ${Math.round(elapsedMs / 1000)}s waiting for ${label} url=${url} ${pageFactsForLog(bodyText)}`;
}
