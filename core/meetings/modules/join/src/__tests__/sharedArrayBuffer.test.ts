// Every join launch carries exactly one --enable-features switch, with SharedArrayBuffer (Teams'
// newer media stack decodes audio in a worklet that needs it) and Playwright's own
// CDPScreenshotNewSurface, which Chromium would otherwise drop because only the last switch counts.
import { getJoinBrowserArgs } from "../browser-args";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  \x1b[32mPASS\x1b[0m  ${msg}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m  ${msg}`); }
}

const found = getJoinBrowserArgs().filter((a) => a.startsWith("--enable-features="));
assert(found.length === 1, `exactly one --enable-features switch (got ${found.length})`);
const features = (found[0] || "").split("=")[1]?.split(",") ?? [];
assert(features.includes("SharedArrayBuffer"), "SharedArrayBuffer is enabled");
assert(features.includes("CDPScreenshotNewSurface"), "Playwright's CDPScreenshotNewSurface survives");

console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
