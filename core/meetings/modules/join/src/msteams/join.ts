import { Page } from "playwright";
import { log, callJoiningCallback } from "../_host";
import { LOGO_CAMERA_START_TIMEOUT_MS, keepsCameraOnForLogo } from "../shared/logo-camera";
import { BotConfig } from "../_host";
import {
  teamsContinueButtonSelectors,
  teamsContinueWithoutMediaSelectors,
  teamsJoinButtonSelectors,
  teamsCameraButtonSelectors,
  teamsCameraSwitchSelectors,
  teamsVideoOptionsButtonSelectors,
  teamsNameInputSelectors,
  teamsComputerAudioRadioSelectors,
  teamsDontUseAudioRadioSelectors,
  teamsSpeakerEnableSelectors,
  teamsSpeakerDisableSelectors
} from "./selectors";
import { dismissTeamsAvConfirmModal, isTeamsAvConfirmModalVisible } from "./modals";
import {
  authRedirectError,
  classifyNonMeetingUrl,
  isMicrosoftLoginUrl,
  meetingOriginHost,
} from "./auth-redirect";
import { TeamsPreJoinTimeoutError, TEAMS_PREJOIN_READY_TIMEOUT_MS } from "./prejoin-timeout";

// NOTE vs the monolith: the WebRTC remote-audio hook and the voice-agent
// virtual-camera flow are RECORDING/HOST concerns and stay outside this brick.
// An embedder that records installs its own page.addInitScript BEFORE calling
// joinMicrosoftTeams — the join layer only enters and observes.

// How long the initial navigation to the Teams page may take. This is a page-load budget, not an
// admission budget: the bot has not reached the waiting room yet, so the lobby budget the control
// plane issues (LOBBY_BUDGET_MS) does not cover this window.
const TEAMS_NAVIGATION_TIMEOUT_MS = 120_000;

async function warmUpTeamsMediaDevices(page: Page): Promise<void> {
  try {
    const result = await page.evaluate(async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          return "getUserMedia unavailable";
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        const tracks = stream.getTracks();
        tracks.forEach((track) => track.stop());
        return `media warm-up success (tracks=${tracks.length})`;
      } catch (err: any) {
        return `media warm-up failed: ${err?.message || err}`;
      }
    });
    log(`[Teams Join] ${result}`);
  } catch (err: any) {
    log(`[Teams Join] Media warm-up evaluate failed: ${err?.message || err}`);
  }
}

/**
 * Wait for the anonymous pre-join screen.
 *
 * The loop watches the URL as well as the DOM: Teams can bounce the meetup-join to the Microsoft
 * sign-in host at any point (it is a client-side navigation, so it happens mid-wait as readily as
 * before the first tick). A sign-in page is terminal on sight — waiting out the timeout there
 * buys nothing but a misleading "pre-join readiness" verdict on a page that has no pre-join.
 *
 * `requestedHost` is the host of the meeting link we were asked to open. A page that ended up on
 * neither that host nor a Teams host is off the meeting (`TeamsJoinRedirectError`). A timeout ON
 * one of those hosts is a stalled pre-join (`TeamsPreJoinTimeoutError`): the limit sits well past
 * the slowest healthy pre-join measured in prod, and the steps after this one only fail slowly
 * against an empty page, so the join stops here and the caller may open the link again.
 */
async function waitForTeamsPreJoinReadiness(
  page: Page,
  timeoutMs: number,
  requestedHost: string | null,
): Promise<void> {
  const start = Date.now();
  let mediaWarmupAttempted = false;
  let continueClickAttempts = 0;
  let continueWithoutMediaClickAttempts = 0;

  while (Date.now() - start < timeoutMs) {
    if (isMicrosoftLoginUrl(page.url())) throw authRedirectError(page.url());

    // v0.10.5 — "Continue without audio or video" confirmation modal.
    // Teams renders this BEFORE the prejoin name input when Chromium's
    // media-permission state is "denied". The modal is intermittent
    // (depends on permission cache state at page boot) but when it
    // appears it BLOCKS the prejoin from rendering — Join now never
    // enables until the modal is dismissed. Click through it eagerly
    // so the prejoin can proceed.
    const continueWithoutMediaSelector = teamsContinueWithoutMediaSelectors.join(", ");
    const continueWithoutMediaVisible = await page
      .locator(continueWithoutMediaSelector)
      .first()
      .isVisible()
      .catch(() => false);
    if (continueWithoutMediaVisible && continueWithoutMediaClickAttempts < 3) {
      continueWithoutMediaClickAttempts += 1;
      log(
        `ℹ️ "Continue without audio or video" modal detected, clicking through ` +
        `(attempt ${continueWithoutMediaClickAttempts})...`,
      );
      try {
        await page.locator(continueWithoutMediaSelector).first().click({ timeout: 5000 });
        log('✅ Dismissed "Continue without audio or video" modal');
      } catch (err: any) {
        log(`ℹ️ Could not click "Continue without audio or video": ${err?.message || err}`);
      }
      await page.waitForTimeout(500);
      continue;
    }

    const joinNowVisible = await page.locator('button:has-text("Join now"), [aria-label*="Join now"]').first().isVisible().catch(() => false);
    const cancelVisible = await page.locator('button:has-text("Cancel"), [aria-label*="Cancel"]').first().isVisible().catch(() => false);
    const nameInputVisible = await page.locator(teamsNameInputSelectors.join(", ")).first().isVisible().catch(() => false);
    const cameraControlVisible = await page
      .locator([
        'button[aria-label="Turn on video"]',
        'button[aria-label="Turn off video"]',
        'button[aria-label="Turn on camera"]',
        'button[aria-label="Turn off camera"]',
        'button[aria-label="Turn camera on"]',
        'button[aria-label="Turn camera off"]',
        ...teamsVideoOptionsButtonSelectors
      ].join(", "))
      .first()
      .isVisible()
      .catch(() => false);
    const computerAudioVisible = await page.locator(teamsComputerAudioRadioSelectors.join(", ")).first().isVisible().catch(() => false);

    if (joinNowVisible || (cancelVisible && (nameInputVisible || cameraControlVisible || computerAudioVisible))) {
      log("✅ Teams pre-join controls are ready");
      return;
    }

    const continueVisible = await page.locator(teamsContinueButtonSelectors[0]).first().isVisible().catch(() => false);
    if (continueVisible && continueClickAttempts < 2) {
      continueClickAttempts += 1;
      log(`ℹ️ Continue button still visible, clicking again (attempt ${continueClickAttempts})...`);
      try {
        await page.locator(teamsContinueButtonSelectors[0]).first().click();
      } catch {}
      await page.waitForTimeout(500);
      continue;
    }

    const permissionGateVisible = await page
      .locator('text=/Select Allow to let Microsoft Teams use your mic and camera/i')
      .first()
      .isVisible()
      .catch(() => false);
    if (permissionGateVisible && !mediaWarmupAttempted) {
      mediaWarmupAttempted = true;
      log("ℹ️ Teams permission gate detected on light-meetings page; running media warm-up...");
      await warmUpTeamsMediaDevices(page);
    }

    await page.waitForTimeout(300);
  }

  const finalUrl = page.url();
  const offMeeting = classifyNonMeetingUrl(finalUrl, requestedHost);
  if (offMeeting) throw offMeeting;
  log(`⚠️ Timed out waiting for Teams pre-join readiness after ${timeoutMs}ms (url=${finalUrl})`);
  throw new TeamsPreJoinTimeoutError(finalUrl, timeoutMs);
}

/** What the pre-join camera step did; see settleTeamsPrejoinCamera. */
export type TeamsPrejoinCamera = "turned-off" | "already-off" | "left-on" | "turned-on" | "stayed-off" | "no-camera";

// The pre-join camera control is a switch: its checked state is the camera's. It carries no
// aria-label, and its title holds a platform-specific shortcut, so neither is read.
const TEAMS_CAMERA_SWITCH = teamsCameraSwitchSelectors.join(", ");
const TEAMS_CAMERA_SWITCH_ON = teamsCameraSwitchSelectors.map((selector) => `${selector}:checked`).join(", ");

/**
 * The pre-join camera, before "Join now". Normally the bot turns it off to be unobtrusive. With
 * the logo camera on (BOT_LOGO_CAMERA, installed by the bot's capture bridge) the camera is the
 * bot's picture, so it has to end up on: it is left on, or turned on where Teams opened the screen
 * with it off, and the log says which - a bot that joins with its camera off shows the default
 * avatar and nothing else would report it. Never throws; the join goes on either way.
 */
export async function settleTeamsPrejoinCamera(
  page: Pick<Page, "locator">,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TeamsPrejoinCamera> {
  if (!keepsCameraOnForLogo("teams", env)) {
    try {
      const cameraButton = page.locator(teamsCameraButtonSelectors[0]);
      await cameraButton.waitFor({ timeout: timeoutMs });
      await cameraButton.click();
      log("✅ Camera turned off");
      return "turned-off";
    } catch (error) {
      log("ℹ️ Camera button not found or already off");
      return "already-off";
    }
  }
  const cameraSwitch = page.locator(TEAMS_CAMERA_SWITCH).first();
  try {
    // Attached, not visible: the switch is a styled input that can sit under its own indicator.
    await cameraSwitch.waitFor({ state: "attached", timeout: timeoutMs });
  } catch (error) {
    log("⚠️ Logo camera is on but the pre-join screen shows no camera switch; joining without a picture");
    return "no-camera";
  }
  try {
    if (await cameraSwitch.isChecked()) {
      log("✅ Camera left on: it shows the bot's logo");
      return "left-on";
    }
    await cameraSwitch.click();
    // Teams checks the switch only once the camera has started, which on a loaded host takes
    // a few seconds.
    await page.locator(TEAMS_CAMERA_SWITCH_ON).first().waitFor({ state: "attached", timeout: LOGO_CAMERA_START_TIMEOUT_MS });
    log("✅ Camera turned on: it shows the bot's logo");
    return "turned-on";
  } catch (error) {
    log("⚠️ Logo camera is on but the pre-join camera stayed off after a click; joining without a picture");
    return "stayed-off";
  }
}

export async function joinMicrosoftTeams(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  // Step 1: Navigate to Teams meeting
  // The navigation budget is deliberately generous: a cold Chromium loading Teams on a loaded
  // host can exceed 60s, and a goto that times out here kills the bot BEFORE it reaches the
  // waiting room, so the run is stamped `join_failure` and the lobby budget never applies.
  // A client that opens meetings itself (the Teams desktop app, by deep link) hands in a page
  // that is already on the pre-join, and its own opener instead of the navigation.
  const openMeeting = botConfig.openMeeting as ((page: Page) => Promise<void>) | undefined;
  if (openMeeting) {
    log("Step 1: Opening the Teams meeting through the client's own opener");
    await openMeeting(page);
  } else {
    log(`Step 1: Navigating to Teams meeting: ${meetingUrl}`);
    await page.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: TEAMS_NAVIGATION_TIMEOUT_MS });
    await page.waitForTimeout(500);
  }

  // Fix 2: Propagate JOINING callback failure — bot must NOT proceed if server rejected
  await callJoiningCallback(botConfig);
  log("Joining callback sent successfully");

  // Step 1b: the navigation landed somewhere. If that somewhere is the Microsoft sign-in host,
  // stop here — every step below hunts for pre-join controls that a sign-in page does not have,
  // and each one of them "succeeds" quietly by continuing.
  if (isMicrosoftLoginUrl(page.url())) throw authRedirectError(page.url());
  const requestedHost = meetingOriginHost(meetingUrl);

  // The launcher page that offers "Continue on this browser" exists only in a browser.
  if (!openMeeting) try {
    log("Step 2: Looking for 'Continue on this browser' button...");
    const continueButton = page.locator(teamsContinueButtonSelectors[0]).first();
    await continueButton.waitFor({ timeout: 10000 });
    await continueButton.click();
    log("✅ Clicked 'Continue on this browser' button");
    // Brief wait before pre-join readiness loop takes over
    await page.waitForTimeout(500);
  } catch (error) {
    log("ℹ️ Continue button not found, continuing...");
  }

  log("Step 2.5: Waiting for Teams pre-join controls...");
  await waitForTeamsPreJoinReadiness(page, TEAMS_PREJOIN_READY_TIMEOUT_MS, requestedHost);

  // NOTE: Steps 3-5 configure the pre-join screen BEFORE clicking "Join now".
  // The pre-join screen shows camera toggle, name input, and audio settings.
  // We must configure all of these before clicking "Join now" in Step 6.

  log("Step 3: Camera handling...");
  await settleTeamsPrejoinCamera(page, 5000);

  log("Step 4: Trying to set display name...");
  try {
    const nameInput = page.locator(teamsNameInputSelectors.join(', ')).first();
    await nameInput.waitFor({ timeout: 5000 });
    await nameInput.fill(botName);
    log(`✅ Display name set to "${botName}"`);
  } catch (error) {
    log("ℹ️ Display name input not found, continuing...");
  }

  log("Step 5: Ensuring Computer audio is selected...");
  try {
    const computerAudioRadio = page.locator(teamsComputerAudioRadioSelectors.join(', ')).first();
    const dontUseAudioRadio = page.locator(teamsDontUseAudioRadioSelectors.join(', ')).first();
    const computerAudioVisible = await computerAudioRadio.isVisible().catch(() => false);

    if (computerAudioVisible) {
      const dontUseAudioChecked =
        (await dontUseAudioRadio.isVisible().catch(() => false)) &&
        (await dontUseAudioRadio.getAttribute('aria-checked')) === 'true';

      if (dontUseAudioChecked) {
        log("⚠️ 'Don't use audio' detected. Switching to Computer audio...");
        await computerAudioRadio.click({ timeout: 5000 });
        await page.waitForTimeout(200);
      } else {
        await computerAudioRadio.click({ timeout: 5000 });
        await page.waitForTimeout(200);
      }
      log("✅ Computer audio selected.");
    } else {
      log("ℹ️ Audio radios not visible. Attempting to force-enable speaker...");
    }

    const speakerOnButton = page.locator(teamsSpeakerEnableSelectors.join(', ')).first();
    const speakerOffButton = page.locator(teamsSpeakerDisableSelectors.join(', ')).first();

    const speakerOnVisible = await speakerOnButton.isVisible().catch(() => false);
    const speakerOffVisible = await speakerOffButton.isVisible().catch(() => false);

    if (speakerOnVisible) {
      await speakerOnButton.click({ timeout: 5000 });
      await page.waitForTimeout(100);
      log("✅ Speaker enabled via toggle.");
    } else if (speakerOffVisible) {
      log("ℹ️ Speaker already enabled.");
    } else {
      log("ℹ️ Speaker controls not visible; continuing with defaults.");
    }

    await page.evaluate(() => {
      const audioEls = Array.from(document.querySelectorAll('audio'));
      audioEls.forEach((el: any) => {
        try {
          el.muted = false;
          el.autoplay = true;
          el.dataset.vexaTouched = 'true';
          if (typeof el.play === 'function') {
            el.play().catch(() => {});
          }
        } catch {}
      });
    });
  } catch (error: any) {
    log(`ℹ️ Could not enforce Computer audio: ${error.message}. Continuing...`);
  }

  log("Step 6: Clicking 'Join now' to enter the meeting...");
  try {
    // Use the more specific "Join now" selector first to avoid ambiguity
    const joinNowButton = page.locator('button:has-text("Join now")').first();
    const joinNowVisible = await joinNowButton.isVisible().catch(() => false);

    if (joinNowVisible) {
      await joinNowButton.click();
      log("✅ Clicked 'Join now' button");
    } else {
      // Fall back to generic join selectors
      const fallbackJoinButton = page.locator(teamsJoinButtonSelectors.join(', ')).first();
      await fallbackJoinButton.waitFor({ timeout: 10000 });
      await fallbackJoinButton.click();
      log("✅ Clicked join button (fallback selector)");
    }
    // Brief wait for Teams to start processing the join request
    await page.waitForTimeout(1000);
  } catch (error) {
    log("⚠️ Join button not found — bot may not be able to enter the meeting");
  }

  // Step 6c: Handle the post-"Join now" AV-confirmation modal (Vexa-ai/vexa#467).
  //
  // Teams' anonymous "light meeting" flow pops "Are you sure you don't want
  // audio or video?" AFTER the Join-now click (camera + mic are off). It blocks
  // the join until dismissed, and leaves the pre-join "Join now" button in the
  // DOM — which admission.ts then mistakes for a lobby and loops on forever.
  // Poll briefly: dismiss the modal, re-click "Join now", and stop once we've
  // reached the lobby or been admitted. See modals.ts for the full rationale.
  log("Step 6c: Handling post-join AV-confirmation modal (if shown)...");
  for (let attempt = 0; attempt < 6; attempt++) {
    const dismissed = await dismissTeamsAvConfirmModal(page);
    if (dismissed) {
      const joinAgain = page.locator('button:has-text("Join now")').first();
      if (await joinAgain.isVisible().catch(() => false)) {
        await joinAgain.click().catch(() => {});
        log("✅ Re-clicked 'Join now' after dismissing AV-confirmation modal");
      }
    }

    // Stop as soon as we've left pre-join: lobby reached or already admitted.
    const inLobby = await page
      .locator('text=/Someone will let you in shortly|Waiting for someone to let you in|Waiting to be admitted/i')
      .first()
      .isVisible()
      .catch(() => false);
    const admitted = await page
      .locator('button[id="hangup-button"], button[aria-label="Leave"], button[data-tid="hangup-main-btn"]')
      .first()
      .isVisible()
      .catch(() => false);
    const modalStillThere = await isTeamsAvConfirmModalVisible(page);
    if (inLobby || admitted || (!dismissed && !modalStillThere)) {
      if (inLobby) log("✅ Reached Teams lobby after Join now");
      if (admitted) log("✅ Admitted to Teams meeting after Join now");
      break;
    }
    await page.waitForTimeout(1000);
  }

  // Mute mic for all bots after join. TTS bots unmute only when speaking
  // (handleSpeakCommand unmutes → speaks → re-mutes).
  log("Step 6b: Muting mic...");
  try {
    await page.keyboard.press("Control+Shift+M");
    await page.waitForTimeout(200);
    log("✅ Mic muted via Ctrl+Shift+M");
  } catch (error) {
    log("ℹ️ Could not mute mic via keyboard shortcut");
  }

  log("Step 7: Checking current state...");
}
