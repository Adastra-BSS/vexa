// A Meet bot that joins signed in launches a browser that does not hide what it is. In the bot's
// own image, on an Attend dev cluster (2026-12-17), Google kept a saved session signed in for the
// headless Chromium with plain flags, and refused it - then cancelled it - for the bot's usual
// launch, whose flags make the browser pass for an ordinary one. So the plain set must stay plain.
import { getDeclaredAutomationBrowserArgs, getJoinBrowserArgs } from "../browser-args";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  \x1b[32mPASS\x1b[0m  ${msg}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m  ${msg}`); }
}

const args = getDeclaredAutomationBrowserArgs();
assert(!args.some((a) => a.includes("AutomationControlled")), "the automation marker is not switched off");
assert(!args.includes("--incognito"), "no incognito: the session's cookies have to reach the page");
assert(!args.some((a) => a.startsWith("--kiosk") || a.startsWith("--window-")), "no window geometry: there is no window");
assert(args.includes("--no-sandbox"), "it can start as root in the bot's container");
assert(args.includes("--use-fake-ui-for-media-stream"), "the camera and microphone prompt is answered");
assert(args.includes("--autoplay-policy=no-user-gesture-required"), "the capture's AudioContexts start running");
assert(args.some((a) => a.startsWith("--lang=")), "the lobby language stays pinned, as the selectors need");
assert(args.every((a) => getJoinBrowserArgs("google_meet").includes(a)), "it adds nothing the usual launch does not have");
assert(getJoinBrowserArgs("google_meet").some((a) => a.includes("AutomationControlled")), "the usual launch is left as it was");

console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
