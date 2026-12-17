/**
 * What the page says while the bot waits: in the lobby for a field or button, and after the knock
 * to be admitted.
 *
 * Meet can drop a guest's request to join without telling the page: the lobby text stays up, the
 * host is shown no knock, and the admission wait looks exactly like a host who has not answered.
 * The lobby can likewise stay on the meeting link without ever showing its name field. The only
 * trace is on the page itself, so the waits write its visible text to the log at set moments.
 * Diagnostic only: nothing here decides whether the bot is waiting, in or refused.
 */

/** The first line waits for the knock to have been sent and answered or dropped. */
export const WAITING_PAGE_FIRST_LOG_MS = 10_000;
export const WAITING_PAGE_LOG_EVERY_MS = 60_000;
/** Lobby and refusal screens are a few short lines; this keeps a whole in-call page out of the log. */
export const WAITING_PAGE_TEXT_LIMIT = 400;

/** Whether a line is due `elapsedMs` into the wait, given when the last one was written (null: none yet). */
export function waitingPageLogDue(elapsedMs: number, lastLoggedMs: number | null): boolean {
  if (lastLoggedMs === null) return elapsedMs >= WAITING_PAGE_FIRST_LOG_MS;
  return elapsedMs - lastLoggedMs >= WAITING_PAGE_LOG_EVERY_MS;
}

/** The page's visible text on one line, cut to the limit. */
function pageTextForLog(bodyText: string): string {
  const lines = bodyText.split("\n").map((line) => line.trim()).filter(Boolean);
  // Double quotes delimit the text in the line, so the page's own are written as single ones.
  const joined = lines.join(" | ").replace(/"/g, "'");
  const text = joined.length > WAITING_PAGE_TEXT_LIMIT ? `${joined.slice(0, WAITING_PAGE_TEXT_LIMIT)}...` : joined;
  return text || "(none)";
}

/** One log line: how long the bot has waited to be admitted, where the page is, and its visible text. */
export function describeWaitingPage(url: string, bodyText: string, elapsedMs: number): string {
  return `[waiting-page] ${Math.round(elapsedMs / 1000)}s url=${url} text="${pageTextForLog(bodyText)}"`;
}

/** The same for the lobby, before the knock: `label` is the field or button the bot is waiting for. */
export function describeLobbyPage(label: string, url: string, bodyText: string, elapsedMs: number): string {
  return `[lobby-page] ${Math.round(elapsedMs / 1000)}s waiting for ${label} url=${url} text="${pageTextForLog(bodyText)}"`;
}
