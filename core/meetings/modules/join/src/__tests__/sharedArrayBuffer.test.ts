// BOT_ENABLE_SHARED_ARRAY_BUFFER: unset leaves the launch flags untouched; "true" adds exactly one
// --enable-features switch that keeps Playwright's CDPScreenshotNewSurface.
import { getJoinBrowserArgs, getMediaFeatureArgs } from "../browser-args";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  \x1b[32mPASS\x1b[0m  ${msg}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m  ${msg}`); }
}

const enableFeatures = (args: string[]) => args.filter((a) => a.startsWith("--enable-features="));

console.log("\n=== 1. Knob unset: no --enable-features ===");
{
  delete process.env.BOT_ENABLE_SHARED_ARRAY_BUFFER;
  assert(getMediaFeatureArgs().length === 0, "getMediaFeatureArgs() is empty when the knob is unset");
  assert(enableFeatures(getJoinBrowserArgs()).length === 0, "getJoinBrowserArgs() carries no --enable-features");
}

console.log("\n=== 2. Knob false: still off ===");
{
  process.env.BOT_ENABLE_SHARED_ARRAY_BUFFER = "false";
  assert(enableFeatures(getJoinBrowserArgs()).length === 0, "BOT_ENABLE_SHARED_ARRAY_BUFFER=false adds nothing");
}

console.log("\n=== 3. Knob true: one switch with both features ===");
{
  process.env.BOT_ENABLE_SHARED_ARRAY_BUFFER = "true";
  const found = enableFeatures(getJoinBrowserArgs());
  assert(found.length === 1, `exactly one --enable-features switch (got ${found.length})`);
  const features = (found[0] || "").split("=")[1]?.split(",") ?? [];
  assert(features.includes("SharedArrayBuffer"), "SharedArrayBuffer is enabled");
  assert(features.includes("CDPScreenshotNewSurface"), "Playwright's CDPScreenshotNewSurface survives");
  delete process.env.BOT_ENABLE_SHARED_ARRAY_BUFFER;
}

console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
