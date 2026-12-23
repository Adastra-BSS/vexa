/**
 * Who records video. meeting-api sends `captureModes: ["audio", "video"]` with EVERY recorded
 * meeting (bot_spawn/service.py), so treating that as the switch recorded the screen of every
 * meeting, Teams included and RECORD_VIDEO off. Teams video is H.264, which this browser cannot
 * decode, so a Teams capture never holds a shared screen. The deployment's RECORD_VIDEO is the
 * switch, and it applies to Google Meet only.
 *
 * Run: npx tsx src/video-recording.test.ts
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startVideoRecording, wantsVideoCapture } from './video-recording';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

const recorded = (platform: string) => ({ platform, recordingEnabled: true, captureModes: ['audio', 'video'] }) as any;

check('a Google Meet meeting with RECORD_VIDEO on is recorded', wantsVideoCapture(recorded('google_meet'), { RECORD_VIDEO: 'true' }), true);
check('a Teams meeting is never recorded, RECORD_VIDEO or not', wantsVideoCapture(recorded('teams'), { RECORD_VIDEO: 'true' }), false);
check('meeting-api\'s captureModes alone do not switch video on', wantsVideoCapture(recorded('google_meet'), {}), false);
check('RECORD_VIDEO off keeps Meet audio-only', wantsVideoCapture(recorded('google_meet'), { RECORD_VIDEO: 'false' }), false);
check('a meeting not recorded at all records no video',
  wantsVideoCapture({ platform: 'google_meet', recordingEnabled: false } as any, { RECORD_VIDEO: 'true' }), false);

// A discarded meeting (`attend discard`): nothing more of the video leaves the bot. The capture
// and the uploader are replaced by recorders; the fragments are real files, as ffmpeg leaves them.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-rec-test-'));
  const fragment = (seq: number): string => { const p = path.join(dir, `${seq}.mp4`); fs.writeFileSync(p, `fragment-${seq}`); return p; };
  const inv = { meeting_id: 7, connectionId: 'c1', recordingUploadUrl: 'http://upload', internalSecret: 's' } as any;

  const run = async (discardAfterFirst: boolean) => {
    const uploads: string[] = [];
    const capture = { stopped: false, cleaned: false };
    let onSegment: (seq: number, absPath: string) => void = () => {};
    let discarded = false;
    const stop = startVideoRecording(inv, () => {}, {
      discarded: () => discarded,
      createCapture: (opts) => {
        onSegment = opts.onSegment;
        return {
          start() {}, getStartTime: () => Date.now() - 1000,
          // The real capture flushes its tail fragment while stopping.
          async stop() { capture.stopped = true; onSegment(2, fragment(2)); },
          async cleanup() { capture.cleaned = true; },
        };
      },
      createUploader: () => ({
        async uploadChunk(_url: string, _token: string, bytes: Buffer, seq: number, isFinal: boolean) { uploads.push(`${seq}:${isFinal ? 'final' : bytes.toString()}`); },
      }),
    });
    onSegment(0, fragment(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (discardAfterFirst) discarded = true;
    onSegment(1, fragment(1));
    await stop();
    return { uploads, capture };
  };

  const kept = await run(false);
  check('kept: every fragment and the final marker are uploaded', kept.uploads.join(','), '0:fragment-0,1:fragment-1,2:fragment-2,3:final');

  const dropped = await run(true);
  check('discarded: nothing recorded after the discard is uploaded, and no final marker', dropped.uploads.join(','), '0:fragment-0');
  check('discarded: the capture is still stopped and cleaned up', dropped.capture.stopped && dropped.capture.cleaned, true);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
