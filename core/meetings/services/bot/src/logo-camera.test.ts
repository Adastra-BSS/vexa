/**
 * The logo camera (BOT_LOGO_CAMERA): the switch, and the init script in a real Chromium.
 *
 * The page side runs in headless Chromium with no fake-device flag, as production launches it:
 * a page that asks for a camera must get the logo frame at its own size and the stream's rate, a
 * page that asks for audio only must not get a video track, and the device list must offer one
 * camera. Where headless Chromium cannot launch the browser part SKIPS LOUDLY with exit 0, the
 * same green-or-skip shape as capture-bridge.boundary.test.ts.
 * Run: npx tsx src/logo-camera.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchPersistentBrowser, type BrowserContext } from '@vexa/remote-browser';
import {
  DEFAULT_LOGO_CAMERA_IMAGE,
  LOGO_CAMERA_FPS,
  loadLogoCameraInitScript,
  logoCameraEnabled,
} from './logo-camera.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

// getUserMedia needs a secure context, which about:blank and data: pages are not.
const ORIGIN = 'https://logo-camera.test/';

/** The PNG's width and height, read from its IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function switchCases(): void {
  console.log('switch');
  check('unset is off', !logoCameraEnabled({}));
  check('"true" is on', logoCameraEnabled({ BOT_LOGO_CAMERA: 'true' }));
  check('" TRUE " is on', logoCameraEnabled({ BOT_LOGO_CAMERA: ' TRUE ' }));
  check('"1" is off: only true turns it on', !logoCameraEnabled({ BOT_LOGO_CAMERA: '1' }));
  check('off installs no script', loadLogoCameraInitScript({}) === null);
  const script = loadLogoCameraInitScript({ BOT_LOGO_CAMERA: 'true' });
  check('on loads the shipped logo', !!script && script.includes(readFileSync(DEFAULT_LOGO_CAMERA_IMAGE).toString('base64')));
}

async function browserCases(): Promise<void> {
  console.log('page');
  const script = loadLogoCameraInitScript({ BOT_LOGO_CAMERA: 'true' });
  if (!script) throw new Error('logo camera script missing');
  const expected = pngSize(readFileSync(DEFAULT_LOGO_CAMERA_IMAGE));

  const dataDir = mkdtempSync(join(tmpdir(), 'vexa-logo-camera-'));
  let context: BrowserContext;
  try {
    ({ context } = await launchPersistentBrowser({ dataDir, args: ['--use-fake-ui-for-media-stream'], headless: true }));
  } catch (error) {
    console.log(`  SKIP headless Chromium unavailable: ${(error as Error).message.split('\n')[0]}`);
    rmSync(dataDir, { recursive: true, force: true });
    return;
  }
  try {
    await context.addInitScript(script);
    await context.route(ORIGIN, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(ORIGIN);

    const result = await page.evaluate(async () => {
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const [track] = stream.getVideoTracks();
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = stream;
      await video.play();
      await new Promise((r) => setTimeout(r, 1000));
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const g = canvas.getContext('2d')!;
      g.drawImage(video, 0, 0);
      // No named helper inside page.evaluate: tsx wraps named functions in a __name() call that the
      // page does not define.
      const settings = track.getSettings();
      track.stop();
      const audioOnly = await navigator.mediaDevices.getUserMedia({ video: false }).catch(() => null);
      return {
        cameras: cameras.length,
        width: video.videoWidth,
        height: video.videoHeight,
        frameRate: settings.frameRate,
        deviceId: settings.deviceId,
        corner: Array.from(g.getImageData(5, 5, 1, 1).data.slice(0, 3)),
        middleRow: Array.from(g.getImageData(0, Math.floor(video.videoHeight / 2), video.videoWidth, 1).data),
        readyStateAfterStop: track.readyState,
        audioOnlyVideoTracks: audioOnly ? audioOnly.getVideoTracks().length : 0,
      };
    });

    check('the device list offers one camera', result.cameras === 1, `got ${result.cameras}`);
    check(
      'the camera has the logo frame size',
      result.width === expected.width && result.height === expected.height,
      `got ${result.width}x${result.height}, want ${expected.width}x${expected.height}`,
    );
    check('the stream runs at the logo rate', result.frameRate === LOGO_CAMERA_FPS, `got ${result.frameRate}`);
    check('the track reports the logo device', result.deviceId === 'vexa-logo-camera', `got ${result.deviceId}`);
    // The shipped frame is a dark icon centred on white. Which pixel of the icon is dark depends on
    // the artwork, so the middle row is searched for one instead of a fixed point being read.
    check('the frame corner is the white background', result.corner.every((c) => c > 240), `got ${result.corner}`);
    let darkPixels = 0;
    for (let i = 0; i < result.middleRow.length; i += 4) {
      if (result.middleRow[i] < 80 && result.middleRow[i + 1] < 80 && result.middleRow[i + 2] < 80) darkPixels++;
    }
    check('the middle of the frame shows the dark icon', darkPixels >= 20, `got ${darkPixels} dark pixels in the middle row`);
    check('a stopped track ends', result.readyStateAfterStop === 'ended', `got ${result.readyStateAfterStop}`);
    check('a request without video gets no logo track', result.audioOnlyVideoTracks === 0, `got ${result.audioOnlyVideoTracks}`);

    // A meeting page may copy the camera track, or ask for the camera twice, and stop one of them.
    // The others must stay the logo camera and keep receiving frames: a live readyState alone would
    // also be true of a frozen picture, so the frames each <video> presents are counted.
    const copies = await page.evaluate(async () => {
      const first = await navigator.mediaDevices.getUserMedia({ video: true });
      const second = await navigator.mediaDevices.getUserMedia({ video: true });
      const [original] = first.getVideoTracks();
      const [other] = second.getVideoTracks();
      const copy = original.clone();
      const copyOfCopy = copy.clone();
      const [streamCopy] = first.clone().getVideoTracks();
      original.stop();
      const videos: HTMLVideoElement[] = [];
      for (const track of [copy, other]) {
        const video = document.createElement('video');
        video.muted = true;
        video.srcObject = new MediaStream([track]);
        // Not awaited: with no frame arriving play() never settles, and that is the failure looked for.
        video.play().catch(() => undefined);
        videos.push(video);
      }
      await new Promise((r) => setTimeout(r, 1500));
      const before = videos.map((video) => video.getVideoPlaybackQuality().totalVideoFrames);
      await new Promise((r) => setTimeout(r, 1500));
      const after = videos.map((video) => video.getVideoPlaybackQuality().totalVideoFrames);
      return {
        separateTracks: original.id !== other.id,
        otherState: other.readyState,
        copyDevice: copy.getSettings().deviceId,
        copyOfCopyDevice: copyOfCopy.getSettings().deviceId,
        streamCopyDevice: streamCopy.getSettings().deviceId,
        copyFrames: after[0] - before[0],
        otherFrames: after[1] - before[1],
      };
    });
    check('each request gets its own track', copies.separateTracks);
    check('stopping one request leaves the other live', copies.otherState === 'live', `got ${copies.otherState}`);
    check('a copy reports the logo device', copies.copyDevice === 'vexa-logo-camera', `got ${copies.copyDevice}`);
    check('a copy of a copy reports the logo device', copies.copyOfCopyDevice === 'vexa-logo-camera', `got ${copies.copyOfCopyDevice}`);
    check('a copied stream reports the logo device', copies.streamCopyDevice === 'vexa-logo-camera', `got ${copies.streamCopyDevice}`);
    // 1.5 s at the logo rate is 7 frames; 3 allows for a slow machine and still rules out a freeze.
    check('a copy keeps receiving frames after the original stops', copies.copyFrames >= 3, `got ${copies.copyFrames} frames in 1.5 s`);
    check('another request keeps receiving frames after the first stops', copies.otherFrames >= 3, `got ${copies.otherFrames} frames in 1.5 s`);
  } finally {
    await context.close().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  switchCases();
  await browserCases();
  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall logo camera checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
