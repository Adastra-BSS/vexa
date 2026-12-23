import { Page, ElementHandle } from "playwright";
import { log, randomDelay, callJoiningCallback } from "../_host";
import { BotConfig } from "../_host";
import {
  googleNameInputSelectors,
  googleContinueAsGuestSelectors,
  googleJoinButtonSelectors,
  googleMicrophoneButtonSelectors,
  googleCameraButtonSelectors,
  googleAuthJoinCtaSelectors,
  googleSignedOutLobbyProbeSelectors,
  googleLobbyIconGlyphSelectors,
  googleLobbyCtaMaxLabelChars
} from "./selectors";
import { HumanizedInteractor, MOCAP_LIBRARY } from "./humanized";
import { AdmissionError } from "../shared/admission";
import { resolveBotUiLocale } from "../browser-args";
import { LOGO_CAMERA_START_TIMEOUT_MS, keepsCameraOnForLogo } from "../shared/logo-camera";
import { describeLobbyPage, waitingPageLogDue } from "./waiting-page";

/** Thrown when authenticated mode detects a signed-out browser profile. Extends AdmissionError so
 *  the JoinDriver's single `instanceof` catch maps the typed `auth_session_missing` outcome to a
 *  PERMANENT completion reason instead of re-raising into a transient (retried) join_failure. */
export class AuthSessionError extends AdmissionError {
  constructor(message: string) {
    super("auth_session_missing", message);
    this.name = "AuthSessionError";
  }
}

/**
 * The signed-in join, or the guest join when Google no longer accepts the session and the embedder
 * asked for that (`guestFallback`). A saved session ends on Google's side at a time nothing on
 * the bot's side can read, and a meeting recorded by a guest is worth more than one not recorded;
 * `onSessionEnded` is how somebody learns the session needs renewing. Only a signed-out verdict
 * falls back: any other failure of the signed-in join is not the session's fault and stands.
 */
export async function joinSignedInOrAsGuest(opts: {
  signedIn: () => Promise<void>;
  asGuest: () => Promise<void>;
  forgetSession: () => Promise<void>;
  guestFallback: boolean;
  onSessionEnded: (reason: string) => void;
}): Promise<void> {
  try {
    await opts.signedIn();
  } catch (e) {
    if (!(e instanceof AuthSessionError) || !opts.guestFallback) throw e;
    opts.onSessionEnded(e.message);
    await opts.forgetSession();
    await opts.asGuest();
  }
}

/**
 * Signed-out guard probe (authenticated mode): a guest lobby renders a name
 * input; a signed-in lobby never does, in any locale. Structural
 * (jsname/attribute) selectors carry the detection so it cannot fail open on a
 * non-English lobby. A probe error on one selector never breaks the guard —
 * the remaining selectors still get their chance.
 */
export async function isGoogleSignedOutLobby(page: Page): Promise<boolean> {
  for (const sel of googleSignedOutLobbyProbeSelectors) {
    try {
      if (await page.locator(sel).first().isVisible()) return true;
    } catch { /* try the next probe selector */ }
  }
  return false;
}

// Google Meet now blocks browser-synthetic input (Playwright/CDP clicks have
// isTrusted=false and no real pointer movement). "humanized" mode routes join
// interactions through real OS-level XTEST input along recorded-style mouse
// trajectories. Default it on for Google Meet; allow explicit override/opt-out.
export function resolveUiInteractionMode(botConfig: BotConfig): "humanized" | "synthetic" {
  if (botConfig.uiInteractionMode) return botConfig.uiInteractionMode;
  return botConfig.platform === "google_meet" ? "humanized" : "synthetic";
}

/** Poll cadence for the ordered selector resolvers. */
const SELECTOR_POLL_MS = 300;
/** The structural CTA scan runs every Nth poll — it is a full-document walk. */
const CTA_SCAN_EVERY_POLLS = 5;
/** The scan only starts once the lobby SPA has had time to finish rendering:
 *  a half-built lobby can momentarily expose exactly one text button that is
 *  not the CTA, and the scan's whole safety argument is uniqueness. */
const CTA_SCAN_GRACE_MS = 8000;
/** Origin tag for the structural scan. DIAGNOSTIC-ONLY: the scan never clicks or
 *  returns a handle to the join flow (owner ruling on #856/#917). It is retained
 *  purely to (a) record candidate labels for the failure diagnostic and (b) emit
 *  a telemetry line when it WOULD have uniquely resolved a lobby the selectors
 *  could not — the evidence a future re-promotion would need. */
export const STRUCTURAL_CTA_ORIGIN = "structural:lobby-primary-cta";

/** Result of the browser-context lobby scan. `el` is non-null ONLY when exactly
 *  one candidate passed — see findLobbyPrimaryCta. `labels` is every candidate's
 *  visible text, kept for the failure diagnostic. */
export interface LobbyCtaScan { el: Element | null; labels: string[] }
export interface LobbyCtaScanOptions { iconGlyphSelector: string; maxLabelChars: number }

/**
 * Locale-agnostic primary-CTA scan for the Google Meet lobby.
 *
 * RUNS IN BROWSER CONTEXT (page.evaluateHandle serializes this function's
 * source), so it is self-contained by construction: it closes over nothing,
 * reads only its argument and `document`, and uses plain CSS. That also makes it
 * directly executable against a jsdom document, which is how join-cta.test.ts
 * pins it against a real DOM rather than a mock.
 *
 * The discriminator is positive and structural, never textual: the lobby's
 * primary CTA is the one visible, enabled <button> that carries a real text
 * label and no icon glyph. Everything else in the lobby is an icon affordance
 * (mic / camera / 3-dot menu) or pairs an icon with its text ("cast this
 * meeting", "use a phone for audio"), so `iconGlyphSelector` removes them
 * without knowing a single word of the UI language.
 *
 * WHY IT CANNOT MIS-CLICK: it returns an element ONLY when exactly one button in
 * the document passes. A second text-labelled button — a consent dialog, a
 * "cancel", an unrecognized icon rendering as ligature text — makes the result
 * ambiguous, and an ambiguous result resolves nothing and clicks nothing. The
 * caller then fails loud with every candidate label recorded. Over-inclusion
 * degrades to a diagnosable timeout; it never degrades to the wrong control.
 */
export function findLobbyPrimaryCta(opts: LobbyCtaScanOptions): LobbyCtaScan {
  const labels: string[] = [];
  const candidates: Element[] = [];
  const buttons = document.querySelectorAll("button");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i] as HTMLButtonElement;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
    if (btn.closest("[hidden]") !== null) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = btn.ownerDocument.defaultView.getComputedStyle(btn);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
    // Icon affordance, in any language.
    if (btn.querySelector(opts.iconGlyphSelector) !== null) continue;
    const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length === 0 || text.length > opts.maxLabelChars) continue;
    // A Material ligature that escaped the icon filter ("mic_off", "more_vert")
    // is not a label: no natural-language CTA contains an underscore.
    if (text.indexOf("_") >= 0) continue;
    // Must contain an actual letter — a glyph/number-only button is not a CTA.
    if (!/\p{L}/u.test(text)) continue;
    labels.push(text);
    candidates.push(btn);
  }
  return { el: candidates.length === 1 ? candidates[0] : null, labels: labels };
}

/** Run findLobbyPrimaryCta in the page and lift the winner into an ElementHandle. */
async function scanLobbyPrimaryCta(
  page: Page
): Promise<{ handle: ElementHandle<Element> | null; labels: string[] }> {
  const opts: LobbyCtaScanOptions = {
    iconGlyphSelector: googleLobbyIconGlyphSelectors.join(", "),
    maxLabelChars: googleLobbyCtaMaxLabelChars,
  };
  let scan: any = null;
  try {
    scan = await page.evaluateHandle(findLobbyPrimaryCta, opts);
    const labels = (await (await scan.getProperty("labels")).jsonValue()) as string[];
    const handle = (await scan.getProperty("el")).asElement();
    return { handle: (handle as ElementHandle<Element>) || null, labels: labels || [] };
  } catch {
    return { handle: null, labels: [] };
  } finally {
    if (scan) { try { await scan.dispose(); } catch { /* best-effort */ } }
  }
}

/**
 * First VISIBLE selector in list order, or null. Order is authoritative: the
 * whole list is re-checked top-down on every poll, so the locale-agnostic entry
 * can never be beaten to the punch by a broader English fallback (or the
 * reverse). A per-selector parse/detach rejection never denies the rest their
 * turn.
 */
async function firstVisibleSelector(
  page: Page,
  selectors: string[]
): Promise<{ handle: ElementHandle<Element>; selector: string } | null> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (!(await loc.isVisible())) continue;
      const handle = await loc.elementHandle({ timeout: 2000 });
      if (handle) return { handle: handle as ElementHandle<Element>, selector: sel };
    } catch { /* invalid selector or detached node — the next entry still gets its chance */ }
  }
  return null;
}

/**
 * Observed page context for a selector miss. Recorded INTO the thrown error so
 * the failure is diagnosable from `meeting.data.last_error` alone — the pods
 * that saw the lobby are long gone by the time anyone reads it (#846 A4).
 */
async function observedPageContext(page: Page): Promise<string> {
  let url = "?";
  try { url = page.url(); } catch { /* best-effort */ }
  try {
    const ctx: any = await page.evaluate(() => ({
      lang: document.documentElement.getAttribute("lang") || "",
      nav: navigator.language || "",
    }));
    return `url=${url} html.lang=${ctx.lang || "?"} navigator.language=${ctx.nav || "?"}`;
  } catch {
    return `url=${url} html.lang=? navigator.language=?`;
  }
}

/** The page's visible text; a page that cannot be read counts as empty. */
async function visiblePageText(page: Page): Promise<string> {
  try { return await page.locator("body").innerText(); } catch { return ""; }
}

/**
 * Say in the log what the lobby page shows when a line is due (see waiting-page.ts). Returns when
 * the last line was written, for the next call.
 */
async function logLobbyPage(page: Page, label: string, elapsedMs: number, lastLoggedMs: number | null): Promise<number | null> {
  if (!waitingPageLogDue(elapsedMs, lastLoggedMs)) return lastLoggedMs;
  log(describeLobbyPage(label, page.url(), await visiblePageText(page), elapsedMs));
  return elapsedMs;
}

/**
 * Screenshot + compose the LOUD failure message for a total selector miss
 * (no-fallbacks.md — a missing control fails with a logged reason + screenshot,
 * never a silent skip). The message keeps its historical prefix verbatim (prod
 * monitoring greps it) and appends the observed locale/URL, plus the visible
 * text-button labels when a structural scan ran — the one datum that turns the
 * next occurrence into a one-look diagnosis.
 */
export async function describeSelectorMiss(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  candidateLabels: string[] | null
): Promise<string> {
  const shot = `/app/storage/screenshots/bot-checkpoint-${label.replace(/[^a-z0-9]+/gi, "-")}-not-found.png`;
  try { await page.screenshot({ path: shot, fullPage: true }); } catch { /* best-effort */ }
  log(`📸 Screenshot: ${label} not found by any of ${selectors.length} selectors (tried: ${selectors.join(" | ")})`);
  // The screenshot stays in the pod; the log line is what survives it.
  log(describeLobbyPage(label, page.url(), await visiblePageText(page), timeoutMs));
  const context = await observedPageContext(page);
  const seen = candidateLabels === null
    ? ""
    : `; visible text buttons: ${candidateLabels.length === 0 ? "(none)" : candidateLabels.map((t) => `"${t}"`).join(" | ")}`;
  return `Could not locate ${label} by any locale-agnostic or English selector after ${timeoutMs}ms (${context}${seen})`;
}

/**
 * The page stopped being the meeting while the bot waited for a lobby element: Google refused the
 * load ("You can't join this video call") or sent the page elsewhere. Thrown the moment it shows,
 * so the link can be opened again without first waiting out the element's whole budget.
 */
export class MeetTurnedAwayError extends Error {
  constructor(label: string, url: string) {
    super(`Google turned the bot away from the meeting while it waited for ${label} (url=${url})`);
    this.name = "MeetTurnedAwayError";
  }
}

/** Asked on every poll of a lobby wait: has the page left the meeting? */
export type TurnedAwayCheck = () => Promise<boolean>;

/**
 * Throw MeetTurnedAwayError when the check says the page left the meeting. A check that itself
 * fails (a page mid-navigation) counts as "still on the meeting": it may only end a wait early,
 * never fail one that would have found its element.
 */
async function stopIfTurnedAway(page: Page, label: string, turnedAway?: TurnedAwayCheck): Promise<void> {
  if (!turnedAway) return;
  let away = false;
  try { away = await turnedAway(); } catch { /* unreadable page: keep waiting */ }
  if (away) throw new MeetTurnedAwayError(label, page.url());
}

/**
 * A lobby step that stands between the bot and the element it waits for: a button the page shows
 * first, which has to be clicked before the element appears.
 */
export interface LobbyStepInTheWay {
  selectors: string[];
  label: string;
  click: (handle: ElementHandle<Element>) => Promise<void>;
}

/** The page swaps the button for the next screen a moment after the click; until then it is left alone. */
export const GUEST_GATE_RECLICK_MS = 5000;

/**
 * Click the step in the way when it shows, at most once per GUEST_GATE_RECLICK_MS. Returns when it
 * was last clicked. A click that fails is logged and the wait goes on: the element may still appear.
 */
async function clearStepInTheWay(page: Page, step: LobbyStepInTheWay | undefined, lastClickedAt: number | null): Promise<number | null> {
  if (!step) return lastClickedAt;
  if (lastClickedAt !== null && Date.now() - lastClickedAt < GUEST_GATE_RECLICK_MS) return lastClickedAt;
  const hit = await firstVisibleSelector(page, step.selectors);
  if (!hit) return lastClickedAt;
  log(`Lobby shows '${step.label}' first (via selector: ${hit.selector}); clicking it.`);
  try { await step.click(hit.handle); } catch (e) { log(`Clicking '${step.label}' failed (${e}); still waiting.`); }
  return Date.now();
}

/**
 * Wait for the FIRST of an ordered selector list to become visible
 * (locale-agnostic selectors first, English text fallbacks last). Returns the
 * matched handle and the selector that won. On total failure: screenshot + LOUD
 * throw carrying the observed locale/URL. With `turnedAway`, the wait ends with
 * MeetTurnedAwayError as soon as the page has left the meeting; it is asked before
 * the selectors, since the page the bot was sent to has fields and buttons of its own.
 * With `inTheWay`, a button the lobby shows before the element is clicked whenever the
 * element itself is not there yet.
 */
export async function waitForAnySelector(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  turnedAway?: TurnedAwayCheck,
  inTheWay?: LobbyStepInTheWay
): Promise<{ handle: ElementHandle<Element>; selector: string }> {
  const started = Date.now();
  let pageLoggedMs: number | null = null;
  let stepClickedAt: number | null = null;
  do {
    await stopIfTurnedAway(page, label, turnedAway);
    const hit = await firstVisibleSelector(page, selectors);
    if (hit) {
      log(`Located ${label} via selector: ${hit.selector}`);
      return hit;
    }
    stepClickedAt = await clearStepInTheWay(page, inTheWay, stepClickedAt);
    pageLoggedMs = await logLobbyPage(page, label, Date.now() - started, pageLoggedMs);
    await page.waitForTimeout(SELECTOR_POLL_MS);
  } while (Date.now() - started < timeoutMs);

  throw new Error(await describeSelectorMiss(page, selectors, timeoutMs, label, null));
}

/**
 * Resolve the Meet lobby's primary admission CTA by the ordered selector list.
 *
 * The structural scan (findLobbyPrimaryCta) still runs on its cadence, but it is
 * DIAGNOSTIC-ONLY (owner ruling on #856/#917): it NEVER returns a handle and the
 * join flow never clicks its element. Two reasons it was demoted from backstop to
 * diagnostic: (1) its uniqueness guard protects against ambiguity but not against
 * a unique-but-WRONG button, and it was only ever proven on fabricated jsdom
 * fixtures; (2) the real fix for the non-English lobby is #856 — the browser UI
 * locale is now pinned, so Meet renders English by construction and the exact
 * selectors above resolve it deterministically.
 *
 * What the scan is kept for: (a) its candidate labels feed the failure diagnostic
 * (so a total miss still records every visible text button), and (b) when it WOULD
 * have uniquely resolved a lobby that the selector list could not, it logs a
 * telemetry line — that is the only evidence a future re-promotion could stand on
 * (does a real non-English lobby exist where the scan uniquely wins?). It does not
 * shorten or lengthen the selector budget.
 */
export async function waitForLobbyCta(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string,
  turnedAway?: TurnedAwayCheck
): Promise<{ handle: ElementHandle<Element>; selector: string }> {
  const started = Date.now();
  const graceMs = Math.min(CTA_SCAN_GRACE_MS, Math.floor(timeoutMs / 3));
  let polls = 0;
  // null until the scan has actually run: "(none)" must mean "the lobby showed
  // no text-labelled button", never "the scan never got to look".
  let lastLabels: string[] | null = null;
  let pageLoggedMs: number | null = null;
  do {
    await stopIfTurnedAway(page, label, turnedAway);
    const hit = await firstVisibleSelector(page, selectors);
    if (hit) {
      log(`Located ${label} via selector: ${hit.selector}`);
      return hit;
    }
    pageLoggedMs = await logLobbyPage(page, label, Date.now() - started, pageLoggedMs);
    if (Date.now() - started >= graceMs && polls % CTA_SCAN_EVERY_POLLS === 0) {
      const scan = await scanLobbyPrimaryCta(page);
      lastLabels = scan.labels;
      // Diagnostic-only: the scan is NOT allowed to resolve the CTA. If it would
      // have uniquely picked a button the selector list has not matched this poll,
      // record that as telemetry — prod evidence for whether a real non-English
      // lobby exists where re-promoting the scan would help. We do NOT click it,
      // and we dispose the handle so nothing downstream can.
      if (scan.handle) {
        log(`structural scan candidate (diagnostic-only): "${scan.labels[0]}"`);
        try { await scan.handle.dispose(); } catch { /* best-effort */ }
      }
    }
    polls++;
    await page.waitForTimeout(SELECTOR_POLL_MS);
  } while (Date.now() - started < timeoutMs);

  throw new Error(await describeSelectorMiss(page, selectors, timeoutMs, label, lastLabels));
}

/**
 * Append `?hl=<lang>` to the Meet URL so the lobby renders in the pinned UI
 * language (#856). This is the lever that matters specifically on the
 * BOT_AUTHENTICATED path: a signed-in Google account's own language preference
 * otherwise wins over the browser's --lang/context locale. `hl` takes the bare
 * language subtag (en-US → en). An existing `hl` on the caller's URL is
 * preserved (never overridden). A malformed URL is returned unchanged.
 */
export function withPinnedMeetLocale(meetingUrl: string, locale: string): string {
  const hl = (locale.split("-")[0] || locale).trim();
  if (!hl) return meetingUrl;
  try {
    const u = new URL(meetingUrl);
    if (!u.searchParams.has("hl")) u.searchParams.set("hl", hl);
    return u.toString();
  } catch {
    return meetingUrl;
  }
}

/**
 * How many more times the meeting link is opened after Google turned the bot away from it. Each
 * load is refused or let in on its own: 8 of 20 loads were refused in a pod on an Attend dev
 * cluster (2026-12-07, longest run 3), so ten loads all refused is about one join in a thousand.
 */
export const MEET_REDIRECT_RETRIES = 9;
const MEET_REDIRECT_SETTLE_MS = 3000;

/**
 * Whether the page has left the meeting it was sent to: another host (Google's product page,
 * workspace.google.com/products/meet), another path on Meet (its home screen), or Meet's own
 * "You can't join this video call", which counts down to that home screen. Attend saw it on four
 * of thirteen guest joins (2026-11-09/10), each a link a later try got into. A URL that cannot be
 * read is never judged off, so this can only add a retry, never mask a real failure.
 */
export function isOffTheMeeting(currentUrl: string, meetingUrl: string, pageText: string): boolean {
  try {
    const now = new URL(currentUrl);
    const sent = new URL(meetingUrl);
    // By the meeting code, not the whole path: Meet itself moves a guest to /meet/<code>.
    const code = sent.pathname.split("/").filter(Boolean).pop() ?? "";
    if (now.host !== sent.host || !now.pathname.split("/").includes(code)) return true;
  } catch {
    return false;
  }
  return pageText.includes("You can't join this video call");
}

/**
 * Whether the page is Google's sign-in page. A bot that joins signed in is only sent there when
 * Google does not accept its session, so it is another host like the product page but not a
 * refused load: no number of loads signs the bot in.
 */
export function isGoogleSignInPage(currentUrl: string): boolean {
  try {
    return new URL(currentUrl).host === "accounts.google.com";
  } catch {
    return false;
  }
}

/**
 * Run one join attempt, opening the meeting link again when it failed because the page was
 * turned away from the meeting - at most `retries` more times. A failure on the meeting itself
 * (a lobby that never showed its button) is not retried, and the last failure is rethrown as is.
 * `signedOut` is asked first, by a join that is meant to be signed in: when it says yes the join
 * fails at once as signed out, a permanent outcome, and the link is not opened again.
 */
export async function withMeetLinkRetry<T>(
  attempt: () => Promise<T>,
  opts: {
    offTheMeeting: () => Promise<boolean>;
    signedOut?: () => Promise<boolean>;
    reopen: () => Promise<void>;
    log: (m: string) => void;
    retries?: number;
  }
): Promise<T> {
  const retries = opts.retries ?? MEET_REDIRECT_RETRIES;
  for (let tried = 0; ; tried++) {
    try {
      return await attempt();
    } catch (e) {
      let signedOut = false;
      try { signedOut = (await opts.signedOut?.()) ?? false; } catch { /* unreadable page */ }
      if (signedOut) {
        throw new AuthSessionError(
          "Google sent the signed-in bot to its sign-in page: the saved session is no longer accepted. Export it again and retry."
        );
      }
      // A page that cannot be read is not known to be off the meeting: the join's own error stands.
      let away = false;
      try { away = await opts.offTheMeeting(); } catch { /* unreadable page */ }
      if (tried >= retries || !away) throw e;
      opts.log(`Google turned the bot away from the meeting (try ${tried + 1} of ${retries + 1}); opening the link again.`);
      await opts.reopen();
    }
  }
}

/** What the lobby's camera step did; see settleMeetLobbyCamera. */
export type MeetLobbyCamera = "turned-off" | "already-off" | "left-on" | "turned-on" | "stayed-off" | "no-camera";

// The control in its on state: the labels that offer to turn the camera off.
const MEET_CAMERA_ON_SELECTOR = googleCameraButtonSelectors.filter((s) => s.includes("Turn off camera")).join(", ");

/**
 * The lobby's camera, before the join is clicked. Normally the bot turns it off to be unobtrusive.
 * With the logo camera on for Meet (BOT_LOGO_CAMERA) the camera is the bot's picture: it is left
 * on, and turned on where Meet opened the lobby with it off, and the log says which. Never throws
 * - a lobby without the control is an outcome, and the join goes on either way.
 */
export async function settleMeetLobbyCamera(
  page: Pick<Page, "waitForSelector">,
  click: (handle: ElementHandle<Element>, label: string) => Promise<void>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MeetLobbyCamera> {
  if (!keepsCameraOnForLogo("google_meet", env)) {
    try {
      const handle = await page.waitForSelector(googleCameraButtonSelectors[0], { timeout: timeoutMs });
      if (handle) {
        await click(handle as ElementHandle<Element>, "camera");
        log("Camera turned off.");
        return "turned-off";
      }
    } catch (e) {
      // No "Turn off camera" control within the wait: the camera is off already, or there is none.
    }
    log("Camera already off or not found.");
    return "already-off";
  }
  let handle: ElementHandle<Element> | null;
  try {
    // Either state of the control: its label says which one the lobby is in.
    handle = await page.waitForSelector(googleCameraButtonSelectors.join(", "), { timeout: Math.max(timeoutMs, 3000) });
  } catch (e) {
    handle = null;
  }
  if (!handle) {
    log("Logo camera is on but the lobby shows no camera control; joining without a picture.");
    return "no-camera";
  }
  try {
    const label = (await handle.getAttribute("aria-label")) || "";
    if (!label.includes("Turn on camera")) {
      log("Camera left on: it shows the bot's logo.");
      return "left-on";
    }
    await click(handle as ElementHandle<Element>, "camera");
    // Meet relabels the control only once the camera has started.
    await page.waitForSelector(MEET_CAMERA_ON_SELECTOR, { timeout: LOGO_CAMERA_START_TIMEOUT_MS });
    log("Camera turned on: it shows the bot's logo.");
    return "turned-on";
  } catch (e) {
    log("Logo camera is on but the lobby camera stayed off after a click; joining without a picture.");
    return "stayed-off";
  }
}

export async function joinGoogleMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  const navUrl = withPinnedMeetLocale(meetingUrl, resolveBotUiLocale());
  await page.goto(navUrl, { waitUntil: "domcontentloaded" });
  await page.bringToFront();

  // Take screenshot after navigation
  await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-navigation.png', fullPage: true });
  log("📸 Screenshot taken: After navigation to meeting URL");

  // --- Call joining callback to notify meeting-api that bot is joining ---
  // Fix 2: Propagate JOINING callback failure — bot must NOT proceed if server rejected
  await callJoiningCallback(botConfig);
  log("Joining callback sent successfully");

  // Brief wait for page elements to settle (networkidle already ensures page loaded)
  await page.waitForTimeout(1000);

  // Record the resolved UI locale on the SUCCESS path too (#856): the locale used
  // to be invisible until a failure. observedPageContext reads navigator.language
  // and <html lang> — with the pin in place these should read en-US / en.
  log(`Lobby locale (#856): ${await observedPageContext(page)}`);

  // --- Humanized input layer (defeats Google Meet input-authenticity detection) ---
  const uiMode = resolveUiInteractionMode(botConfig);
  let humanizer: HumanizedInteractor | null = null;
  if (uiMode === "humanized") {
    humanizer = new HumanizedInteractor(MOCAP_LIBRARY, {
      log,
      onMissScreenshot: async (p, reason) => {
        await p.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-humanized-click-miss.png', fullPage: true });
        log(`📸 Screenshot: humanized click abandoned as off-target — ${reason}`);
      },
    });
    if (!(await humanizer.available())) {
      log("WARNING: humanized UI mode requested but xdotool/X display is unavailable — falling back to synthetic input. Install xdotool+xclip in the bot image.");
      humanizer = null;
    } else {
      log("Humanized UI interaction mode active (OS-level XTEST input).");
    }
  }

  // Click a resolved element handle via humanized motion, falling back to a
  // synthetic handle click if humanized interaction is off or errors.
  const clickHandle = async (handle: ElementHandle<Element>, label: string): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.navigateAndClick(page, handle);
        return;
      } catch (e) {
        log(`Humanized click failed for '${label}' (${e}); falling back to synthetic click.`);
      }
    }
    await handle.click();
  };

  // Fill a text field via humanized click+paste, falling back to page.fill.
  const fillField = async (
    handle: ElementHandle<Element>,
    selector: string,
    text: string,
    label: string
  ): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.fillField(page, handle, text);
        return;
      } catch (e) {
        log(`Humanized fill failed for '${label}' (${e}); falling back to page.fill.`);
      }
    }
    await page.fill(selector, text);
  };

  // Google refuses a load of the meeting link about as often as it lets one in, signed in or not,
  // and each load is judged on its own: either lobby is opened again when the page was turned away.
  const meetLinkRetry = {
    offTheMeeting: turnedAway,
    signedOut: botConfig.authenticated ? async () => isGoogleSignInPage(page.url()) : undefined,
    reopen: async () => {
      await page.goto(navUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(MEET_REDIRECT_SETTLE_MS);
    },
    log,
  };
  const asGuest = () => withMeetLinkRetry(joinAsGuest, { ...meetLinkRetry, signedOut: undefined });
  if (!botConfig.authenticated) {
    await asGuest();
  } else {
    await joinSignedInOrAsGuest({
      signedIn: () => withMeetLinkRetry(joinSignedIn, meetLinkRetry),
      asGuest,
      // Cookies Google no longer accepts would send the guest lobby to the sign-in page as well.
      forgetSession: async () => {
        await page.context().clearCookies();
        await meetLinkRetry.reopen();
      },
      guestFallback: Boolean(botConfig.guestFallback),
      onSessionEnded: (reason) => {
        log(`The saved Google session is no longer accepted (${reason}); joining as a guest instead.`);
        botConfig.onSessionEnded?.(reason);
      },
    });
  }

  async function joinSignedIn(): Promise<void> {
    // Authenticated flow: browser is logged into Google, skip name input
    log("Authenticated mode: skipping name input (using Google account identity)");

    // Wait for the lobby to fully load (SPA needs time after domcontentloaded)
    log("Waiting for lobby to load...");
    await page.waitForTimeout(5000);
    // A refused load shows here already; the mic and camera steps below would only wait on it.
    await stopIfTurnedAway(page, "the signed-in lobby", turnedAway);

    // Diagnostic screenshot to see what the lobby shows
    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-auth-lobby.png', fullPage: true });
    log("📸 Diagnostic screenshot: auth lobby state");

    // Mute the mic, and settle the camera, if visible
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 3000 });
      if (micHandle) { await clickHandle(micHandle, "microphone"); log("Microphone muted."); }
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    await settleMeetLobbyCamera(page, clickHandle, 3000);

    // Authenticated lobby: one primary CTA — "Join now" (standard join),
    // "Switch here" (same account already in the call) or "Ask to join"
    // (host approval required) — or any localized equivalent. The CTA is
    // located by the ordered selector list (googleAuthJoinCtaSelectors, exact
    // text first now the UI locale is pinned — #856). The structural scan runs
    // diagnostic-only and never clicks; waitForLobbyCta fails LOUD (screenshot +
    // selector list + observed locale) if no CTA appears.
    const { handle: ctaHandle, selector: ctaSelector } = await waitForLobbyCta(
      page,
      googleAuthJoinCtaSelectors,
      30000,
      "authenticated join CTA",
      turnedAway
    );

    // Signed-out guard: a guest lobby (name input rendered) means the persisted
    // browser profile is signed out — fail closed with a typed error instead of
    // silently joining as an anonymous guest. The probe is structural, so the
    // guard holds on non-English lobbies too. A signed-in account that is
    // merely not pre-admitted shows no name input and proceeds to knock.
    if (await isGoogleSignedOutLobby(page)) {
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-auth-signed-out.png', fullPage: true });
      log("📸 Screenshot: authenticated mode but browser profile is signed out (guest lobby).");
      throw new AuthSessionError(
        "Browser profile signed out — cannot authenticate with Google. Re-authenticate the profile and retry."
      );
    }

    // What the lobby shows at the click, and whether it shows an account: the only trace of
    // whether Google took the session once the pod is gone.
    log(describeLobbyPage("the join click", page.url(), await visiblePageText(page), 0));
    await clickHandle(ctaHandle, "authenticated_join");
    log(`Bot clicked the authenticated join CTA (via ${ctaSelector}).`);

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-join-now.png', fullPage: true });
    log("📸 Screenshot taken: After join click (authenticated)");
  }

  async function turnedAway(): Promise<boolean> {
    return isOffTheMeeting(page.url(), navUrl, await visiblePageText(page));
  }

  async function joinAsGuest(): Promise<void> {
    // Anonymous flow: enter bot name and ask to join
    log("Attempting to find name input field...");

    const { handle: nameHandle, selector: nameFieldSelector } = await waitForAnySelector(
      page,
      googleNameInputSelectors,
      120000,
      "name input",
      turnedAway,
      {
        selectors: googleContinueAsGuestSelectors,
        label: "Continue as guest",
        click: (handle) => clickHandle(handle, "continue_as_guest"),
      }
    );
    log("Name input field found.");

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-name-field-found.png', fullPage: true });

    await fillField(nameHandle!, nameFieldSelector, botName, "name");

    // Mute the mic, and settle the camera, if available
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 1000 });
      if (micHandle) await clickHandle(micHandle, "microphone");
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    await settleMeetLobbyCamera(page, clickHandle, 1000);

    const { handle: joinHandle } = await waitForLobbyCta(
      page,
      googleJoinButtonSelectors,
      60000,
      "join button",
      turnedAway
    );
    await clickHandle(joinHandle!, "ask_to_join");
    log(`${botName} joined the Google Meet Meeting.`);

    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-0-after-ask-to-join.png', fullPage: true });
    log("📸 Screenshot taken: After clicking 'Ask to join'");
  }
}
