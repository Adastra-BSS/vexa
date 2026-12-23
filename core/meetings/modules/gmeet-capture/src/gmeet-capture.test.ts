/**
 * gmeet-capture golden — the PURE cores (no DOM): the glow→name binding decision and the energy↔glow
 * channel binder. The DOM capture itself (pcm/audio/glow scraping) is validated LIVE (extension/bot in
 * a real Meet), so this golden pins the attribution logic that has no business touching a page.
 * Run: npm test  or  npx tsx src/gmeet-capture.test.ts
 */
import { pickBoundName } from "./gmeet-capture-v1.js";
import { GmeetChannelBinder } from "./gmeet-channel-binder.js";
import { summarizeMediaElements, tapKey, tappableStreams } from "./gmeet-capture.js";

let failed = 0;
const check = (name: string, cond: boolean) => { console.log(`  ${cond ? "✅" : "❌"} ${name}`); if (!cond) failed++; };

// pickBoundName — honest binding: a name only when EXACTLY one tile is lit.
check("one tile lit → that name", pickBoundName(["Alice"]) === "Alice");
check("no tile lit → undefined (silence/settling)", pickBoundName([]) === undefined);
check("two tiles lit → undefined (overlap is ambiguous — never guess)", pickBoundName(["Alice", "Bob"]) === undefined);

// GmeetChannelBinder — each channel binds to the tile whose glow tracks its audio energy.
const b = new GmeetChannelBinder({ tauMs: 2500, loudThreshold: 0.02, minScore: 2.5 });
b.recordGlow("Alice", false, 0);                          // Alice's solo: she glows while channel 0 is loud
for (let t = 0; t <= 600; t += 100) b.nameForChannel(0, t, 0.5);
b.recordGlow("Alice", true, 650);
b.recordGlow("Bob", false, 700);                          // Bob's solo: he glows while channel 1 is loud
for (let t = 700; t <= 1300; t += 100) b.nameForChannel(1, t, 0.5);
check("channel 0 ↔ Alice (energy tracked her glow)", b.nameForChannel(0, 1350, 0) === "Alice");
check("channel 1 ↔ Bob", b.nameForChannel(1, 1350, 0) === "Bob");

const b2 = new GmeetChannelBinder({ minScore: 2.5 });
b2.recordGlow("Zoe", false, 0);
b2.nameForChannel(7, 0, 0.5);                             // a single loud frame → score 1 < minScore
check("below the confidence floor → UNKNOWN (leak-free, never a guess)", b2.nameForChannel(7, 10, 0) === undefined);

// tapKey - one tap per audio track, however many elements or streams carry it.
check("two streams carrying the same track are one tap", tapKey("stream-a", ["track-1"]) === tapKey("stream-b", ["track-1"]));
check("different tracks are different taps", tapKey("stream-a", ["track-1"]) !== tapKey("stream-a", ["track-2"]));
check("a stream with no audio track falls back to its own id", tapKey("stream-a", []) === "stream:stream-a");

// tappableStreams - the page's elements first, then what the host tapped off the page's own
// playback; a stream is worth a tap only while it carries a live audio track.
{
  const track = (id: string, readyState = "live") => ({ id, readyState });
  const stream = (id: string, tracks: Array<{ id: string; readyState: string }>) => ({ id, getAudioTracks: () => tracks }) as unknown as MediaStream;
  const element = stream("el", [track("t1")]);
  const rendered = stream("r", [track("t2")]);
  const ended = stream("gone", [track("t3", "ended")]);
  const empty = stream("video-only", []);
  const out = tappableStreams([element], [rendered, ended, empty]);
  check("element streams and rendered streams are both tapped, elements first", out.length === 2 && out[0] === element && out[1] === rendered);
  check("a rendered stream the page also shows in an element is one tap", tappableStreams([element], [stream("again", [track("t1")])]).length === 1);
  check("with nothing rendered the elements stand alone", tappableStreams([element], []).length === 1);
}

// summarizeMediaElements - what the page holds when no stream could be tapped, as one log line.
check("an empty page says so", summarizeMediaElements([]) === "no audio or video elements on the page");
check(
  "each way an element can fail the tap is counted",
  summarizeMediaElements([
    { tag: "audio", paused: true, hasStream: true, audioTracks: 1, liveAudioTracks: 1, mutedAudioTracks: 1 },
    { tag: "audio", paused: false, hasStream: true, audioTracks: 1, liveAudioTracks: 1, mutedAudioTracks: 0 },
    { tag: "audio", paused: false, hasStream: false, audioTracks: 0, liveAudioTracks: 0, mutedAudioTracks: 0 },
    { tag: "video", paused: false, hasStream: true, audioTracks: 0, liveAudioTracks: 0, mutedAudioTracks: 0 },
  ]) === "3 audio + 1 video element(s): 1 paused, 3 with a stream, 2 with an audio track (2 live, 1 muted), 1 tappable",
);

if (failed) { console.error(`\n❌ gmeet-capture: ${failed} checks FAILED.`); process.exit(1); }
console.log(`\n✅ gmeet-capture: pure cores pass — honest glow binding + energy↔glow channel correlation. (DOM capture is live-validated.)`);
