/**
 * The logo camera switch (BOT_LOGO_CAMERA) as the join flows read it.
 *
 * The bot service installs a camera that shows a still logo; a join flow that would turn the
 * camera off has to leave it on instead, or the logo never reaches the meeting. Which platforms
 * do so is stated once, here: the bot installs the camera for exactly these, so the two cannot
 * drift apart. A platform outside the list gets no camera and its join flow is untouched.
 */

/** The platforms whose join flow leaves the camera on for the logo. */
export const LOGO_CAMERA_PLATFORMS: readonly string[] = ["teams", "google_meet"];

/** How long a join waits for the camera control to show the camera on after clicking it. */
export const LOGO_CAMERA_START_TIMEOUT_MS = 5000;

/** True only for "true" (any case, surrounding spaces ignored): a deployment switch, not a truthy value. */
export function logoCameraEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.BOT_LOGO_CAMERA || "").trim().toLowerCase() === "true";
}

/** Whether this platform's join leaves the camera on because it is the bot's logo. */
export function keepsCameraOnForLogo(platform: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return logoCameraEnabled(env) && LOGO_CAMERA_PLATFORMS.includes(platform);
}
