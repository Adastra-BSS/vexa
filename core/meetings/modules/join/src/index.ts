/**
 * @vexa/join — the isolated meeting joining layer (Google Meet + MS Teams + Zoom web client + Jitsi Meet).
 *
 * Public surface. Everything below imports only from within this package
 * (verify with `npm run check:isolation`). The embedder supplies a Page and
 * observes state through hooks; recording, transcription, Redis, and the
 * meeting-api callbacks all live OUTSIDE this boundary.
 */
import type { Page } from "playwright";
import { joinGoogleMeeting } from "./googlemeet/join";
import { waitForGoogleMeetingAdmission, checkForGoogleAdmissionSilent } from "./googlemeet/admission";
import { prepareForRecording, leaveGoogleMeet } from "./googlemeet/leave";
import { startGoogleRemovalMonitor } from "./googlemeet/removal";
import { CHAT_ERROR_DETAIL_CHARS, GOOGLE_MEET_CHAT_BUTTON_TIMEOUT_MS, loadGoogleMeetChat, sendGoogleMeetChatMessage, type GoogleMeetChatFailure, type GoogleMeetChatLoadResult, type GoogleMeetDialogReport, type GoogleMeetChatSendResult } from "./googlemeet/chat";
import { joinMicrosoftTeams } from "./msteams/join";
import { joinTeamsWithRetry } from "./msteams/join-retry";
import { waitForTeamsMeetingAdmission, checkForTeamsAdmissionSilent } from "./msteams/admission";
import { prepareForRecording as prepareForTeamsRecording, leaveMicrosoftTeams } from "./msteams/leave";
import { probeTeamsCall, startTeamsRemovalMonitor, type TeamsCallProbe, type TeamsRemovalKind } from "./msteams/removal";
import { TEAMS_CHAT_BUTTON_TIMEOUT_MS, nudgeTeamsPointer, openTeamsChatPane, refreshTeamsChatPane, sendTeamsChatMessage, type TeamsChatFailure, type TeamsChatOpenResult, type TeamsChatSendResult } from "./msteams/chat";
import { joinZoomMeeting, buildZoomWebClientUrl } from "./zoom/join";
import { waitForZoomMeetingAdmission, checkForZoomAdmissionSilent } from "./zoom/admission";
import { leaveZoomMeeting, dismissZoomPopups } from "./zoom/leave";
import { startZoomRemovalMonitor } from "./zoom/removal";
import { joinJitsiMeeting, buildJitsiMeetingUrl } from "./jitsi/join";
import { waitForJitsiMeetingAdmission, checkForJitsiAdmissionSilent } from "./jitsi/admission";
import { leaveJitsiMeeting } from "./jitsi/leave";
import { startJitsiRemovalMonitor } from "./jitsi/removal";
import { startDebugView } from "./shared/escalation";
import { setHooks, type BotConfig, type Hooks, type JoinState } from "./_host";
import { JOIN_BROWSER_ARGS, getJoinBrowserArgs } from "./browser-args";

export type { BotConfig, Hooks, JoinState };
export { startDebugView, setHooks };
// Canonical browser launch args — the vexa-bot service and the debug harness both
// build on this ONE set (browser-args.ts), so join↔bot flags never drift.
export { JOIN_BROWSER_ARGS, getJoinBrowserArgs };
// Post into the Teams meeting chat once seated (the bot's join notice).
// ...and keep the chat pane open for the bot's chat commands.
export { TEAMS_CHAT_BUTTON_TIMEOUT_MS, openTeamsChatPane, sendTeamsChatMessage };
// ...and keep a long-seated guest receiving it: reopen the pane, nudge the pointer.
export { nudgeTeamsPointer, refreshTeamsChatPane };
export type { TeamsChatFailure, TeamsChatOpenResult, TeamsChatSendResult };
// Post into the Google Meet in-call chat once seated (the bot's join notice on Meet).
export { CHAT_ERROR_DETAIL_CHARS, GOOGLE_MEET_CHAT_BUTTON_TIMEOUT_MS, sendGoogleMeetChatMessage };
// ...and open the panel once so the page holds the messages the bot's chat commands are read from.
export { loadGoogleMeetChat };
export type { GoogleMeetChatFailure, GoogleMeetChatLoadResult, GoogleMeetChatSendResult, GoogleMeetDialogReport };
// How a Teams stay ended: a participant removed the bot, or the call went away under it.
export type { TeamsRemovalKind };

export type Platform = "google_meet" | "teams" | "zoom" | "jitsi";

export interface JoinResult {
  admitted: boolean;
  state: JoinState;
}

export interface JoinOptions {
  meetingUrl: string;
  /** which platform's join flow to run; default: inferred from meetingUrl */
  platform?: Platform;
  botName?: string;
  /** meeting passcode — filled into zoom's passcode screen / jitsi's room-password prompt */
  passcode?: string;
  /** force "humanized" (X11) or "synthetic" (CDP) input; default: humanized for gmeet */
  uiInteractionMode?: "humanized" | "synthetic";
  /** join as a signed-in user — caller hands in a persistent, logged-in context
   *  (e.g. from @vexa/remote-browser); the brick skips guest name-entry. */
  authenticated?: boolean;
  /** google_meet, with `authenticated`: when Google no longer accepts the signed-in session, join
   *  as a guest instead of failing the join. For a session the embedder cannot renew on the spot. */
  guestFallback?: boolean;
  /** Told once when `guestFallback` was taken, with what Google showed. */
  onSessionEnded?: (reason: string) => void;
  waitingRoomTimeoutMs?: number;
  /** turn on the live debug view (VNC pixels on Linux, CDP control anywhere) */
  debug?: boolean;
  hooks?: Partial<Hooks>;
}

/** Infer the platform from the meeting URL. Throws on an unrecognized host. */
export function resolvePlatform(meetingUrl: string): Platform {
  if (meetingUrl.includes("meet.google.com")) return "google_meet";
  if (meetingUrl.includes("teams.microsoft.com") || meetingUrl.includes("teams.live.com")) return "teams";
  // Canonical zoom.us / *.zoom.us only — white-label portals (LFX etc.) can't be
  // inferred from the URL; the embedder passes platform: "zoom" explicitly.
  // Same rule for Jitsi: only the canonical public deployments are inferable —
  // a self-hosted Jitsi lives on an arbitrary host, so the embedder passes
  // platform: "jitsi" explicitly.
  try {
    const host = new URL(meetingUrl).hostname;
    if (host === "zoom.us" || host.endsWith(".zoom.us")) return "zoom";
    if (host === "meet.jit.si" || host === "8x8.vc" || host.endsWith(".8x8.vc")) return "jitsi";
  } catch { /* fall through to throw below */ }
  throw new Error(`Cannot infer platform from meeting URL: ${meetingUrl}`);
}

/**
 * Drive a meeting join to its admission verdict on the page you hand in.
 * Returns once admitted, rejected, or timed out. Does NOT record or transcribe.
 */
/** Default bot name, reads env at call time so tests and the server-side proxy observe it when set. */
export function defaultBotName(): string {
  return process.env.DEFAULT_BOT_NAME?.trim() || "Vexa Join Layer";
}

export async function joinMeeting(page: Page, opts: JoinOptions): Promise<JoinResult> {
  if (opts.hooks) setHooks(opts.hooks);

  const platform = opts.platform ?? resolvePlatform(opts.meetingUrl);
  const botConfig: BotConfig = {
    platform,
    botName: opts.botName ?? defaultBotName(),
    passcode: opts.passcode,
    authenticated: opts.authenticated,
    guestFallback: opts.guestFallback,
    onSessionEnded: opts.onSessionEnded,
    uiInteractionMode: opts.uiInteractionMode,
    automaticLeave: { waitingRoomTimeout: opts.waitingRoomTimeoutMs ?? 180_000 },
  };

  let debugInfo;
  if (opts.debug) {
    debugInfo = await startDebugView();
    setHooks({}); // ensure default state-logger is installed if none supplied
  }

  let admitted: boolean;
  if (platform === "teams") {
    admitted = await joinTeamsWithRetry(page, opts.meetingUrl, botConfig);
  } else if (platform === "zoom") {
    await joinZoomMeeting(page, opts.meetingUrl, botConfig.botName!, botConfig);
    admitted = await waitForZoomMeetingAdmission(
      page, botConfig.automaticLeave!.waitingRoomTimeout, botConfig,
    );
  } else if (platform === "jitsi") {
    await joinJitsiMeeting(page, opts.meetingUrl, botConfig.botName!, botConfig);
    admitted = await waitForJitsiMeetingAdmission(
      page, botConfig.automaticLeave!.waitingRoomTimeout, botConfig,
    );
  } else if (platform === "google_meet") {
    await joinGoogleMeeting(page, opts.meetingUrl, botConfig.botName!, botConfig);
    admitted = await waitForGoogleMeetingAdmission(
      page, botConfig.automaticLeave!.waitingRoomTimeout, botConfig,
    );
  } else {
    // Explicit refusal, never a fallthrough: an unknown platform used to silently run the GOOGLE
    // MEET join flow against whatever URL it was handed — the wrong flow on the wrong site, failing
    // minutes later with misattributed selector errors instead of naming the real problem here.
    throw new Error(
      `Unsupported platform '${platform}' — this join layer drives google_meet, teams, zoom, jitsi`,
    );
  }

  return { admitted: !!admitted, state: admitted ? "admitted" : "awaiting_admission" };
}

export { joinGoogleMeeting, waitForGoogleMeetingAdmission, checkForGoogleAdmissionSilent, prepareForRecording, leaveGoogleMeet, startGoogleRemovalMonitor };
// AdmissionError carries a TYPED `outcome` (denial / lobby_timeout / join_failure / auth_session_missing).
// It is THROWN by the join/admission path; the JoinDriver adapter catches it and maps the outcome → a
// JoinOutcome so a host DENIAL is recorded as a permanent `rejected` — and a signed-out profile
// (AuthSessionError, an AdmissionError subclass) as the permanent `auth_session_missing` — never
// collapsed into a transient (retried) `join_failure` (G1).
export { AdmissionError } from "./shared/admission";
export { LOGO_CAMERA_PLATFORMS, keepsCameraOnForLogo, logoCameraEnabled } from "./shared/logo-camera";
export type { AdmissionOutcome } from "./shared/admission";
export { AuthSessionError } from "./googlemeet/join";
export { joinMicrosoftTeams, waitForTeamsMeetingAdmission, checkForTeamsAdmissionSilent, prepareForTeamsRecording, leaveMicrosoftTeams, startTeamsRemovalMonitor, probeTeamsCall };
export type { TeamsCallProbe };
// The Teams anonymous-join origin guard. A meetup-join redirected to the Microsoft sign-in host
// terminates the join THERE with `TeamsJoinRedirectError` — deliberately not an AdmissionError, so
// the orchestrator's join catch carries its `reasonCode` into the terminal event's reason text
// instead of the sealed enum flattening it into a nameless admission timeout. See auth-redirect.ts.
export {
  TeamsJoinRedirectError, TEAMS_AUTH_REDIRECT, TEAMS_OFF_MEETING_ORIGIN,
  isMicrosoftLoginUrl, isTeamsMeetingUrl,
} from "./msteams/auth-redirect";
export type { TeamsJoinRedirectReason } from "./msteams/auth-redirect";
// A Teams pre-join that never rendered ends with `TeamsPreJoinTimeoutError`, by the same
// reason-text route as the redirect above; `joinMeeting` retries it once in the same page.
export {
  TeamsPreJoinTimeoutError, TEAMS_PREJOIN_TIMEOUT, TEAMS_PREJOIN_READY_TIMEOUT_MS,
} from "./msteams/prejoin-timeout";
export { TEAMS_JOIN_MAX_ATTEMPTS } from "./msteams/join-retry";
export { joinZoomMeeting, buildZoomWebClientUrl, waitForZoomMeetingAdmission, checkForZoomAdmissionSilent, leaveZoomMeeting, dismissZoomPopups, startZoomRemovalMonitor };
export { joinJitsiMeeting, buildJitsiMeetingUrl, waitForJitsiMeetingAdmission, checkForJitsiAdmissionSilent, leaveJitsiMeeting, startJitsiRemovalMonitor };
