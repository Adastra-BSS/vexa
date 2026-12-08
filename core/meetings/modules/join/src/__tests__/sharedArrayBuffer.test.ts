// A Teams launch carries exactly one --enable-features switch, with SharedArrayBuffer (Teams'
// newer media stack decodes audio in a worklet that needs it) and Playwright's own
// CDPScreenshotNewSurface, which Chromium would otherwise drop because only the last switch counts.
// Every other platform launches without the switch, as it did before Teams needed it: a Google
// Meet bot on a build that set it everywhere was admitted and found no audio stream on the page
// (Attend dev-rukhun, 2026-12-07, Vexa meeting 23), where the build before had found three.
import { getJoinBrowserArgs } from "../browser-args";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  \x1b[32mPASS\x1b[0m  ${msg}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m  ${msg}`); }
}

const enableFeatures = (platform?: string) => getJoinBrowserArgs(platform).filter((a) => a.startsWith("--enable-features="));
const found = getJoinBrowserArgs("teams").filter((a) => a.startsWith("--enable-features="));
assert(found.length === 1, `exactly one --enable-features switch (got ${found.length})`);
const features = (found[0] || "").split("=")[1]?.split(",") ?? [];
assert(features.includes("SharedArrayBuffer"), "SharedArrayBuffer is enabled");
assert(features.includes("CDPScreenshotNewSurface"), "Playwright's CDPScreenshotNewSurface survives");
for (const platform of ["google_meet", "zoom", "jitsi"]) {
  assert(enableFeatures(platform).length === 0, `${platform} launches without an --enable-features switch`);
}
assert(enableFeatures().length === 0, "a launch that names no platform gets no platform's switch");
assert(
  JSON.stringify(getJoinBrowserArgs("google_meet")) === JSON.stringify(getJoinBrowserArgs("teams").filter((a) => !a.startsWith("--enable-features="))),
  "the switch is the only difference between a Meet and a Teams launch",
);

console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
