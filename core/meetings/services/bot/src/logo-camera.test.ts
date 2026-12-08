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
import { crc32, deflateSync } from 'node:zlib';
import { launchPersistentBrowser, type BrowserContext } from '@vexa/remote-browser';
import {
  DEFAULT_LOGO_CAMERA_IMAGE,
  LOGO_CAMERA_FPS,
  LOGO_CAMERA_IMAGE_ENV,
  loadLogoCameraInitScript,
  logoCameraEnabled,
  logoCameraInitScript,
} from './logo-camera.js';

type Page = ReturnType<BrowserContext['pages']>[number];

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

/** A PNG of one colour, standing in for a deployment's own picture. */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // truecolour, no alpha
  // Each row is a filter byte (0: none) and then its pixels.
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function switchCases(): void {
  console.log('switch');
  check('unset is off', !logoCameraEnabled({}));
  check('"true" is on', logoCameraEnabled({ BOT_LOGO_CAMERA: 'true' }));
  check('" TRUE " is on', logoCameraEnabled({ BOT_LOGO_CAMERA: ' TRUE ' }));
  check('"1" is off: only true turns it on', !logoCameraEnabled({ BOT_LOGO_CAMERA: '1' }));
  check('off installs no script', loadLogoCameraInitScript('teams', {}) === null);
  const script = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true' });
  check('on loads the shipped logo', !!script && script.includes(readFileSync(DEFAULT_LOGO_CAMERA_IMAGE).toString('base64')));
  // The camera is installed where the join flow leaves it on for the logo: Teams and Meet.
  // Elsewhere a camera in the device list would only change a pre-join screen whose join flow was
  // written for a bot without one.
  check('on installs the script for google_meet', !!loadLogoCameraInitScript('google_meet', { BOT_LOGO_CAMERA: 'true' }));
  for (const platform of ['zoom', 'jitsi'] as const) {
    check(`on installs no script for ${platform}`, loadLogoCameraInitScript(platform, { BOT_LOGO_CAMERA: 'true' }) === null);
  }
  const warnings: string[] = [];
  const missing = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true' }, join(tmpdir(), 'vexa-no-such-logo.png'), (m) => warnings.push(m));
  check('an unreadable logo file installs no script instead of throwing', missing === null, 'got a script');
  check('and says so once', warnings.length === 1 && warnings[0].includes('unreadable'), `got ${JSON.stringify(warnings)}`);
}

/** The deployment's own picture (BOT_LOGO_CAMERA_IMAGE) in place of the shipped logo. */
function ownImageCases(): void {
  console.log('own image');
  const shipped = readFileSync(DEFAULT_LOGO_CAMERA_IMAGE).toString('base64');
  const own = solidPng(64, 36, [200, 30, 30]).toString('base64');
  const on = { BOT_LOGO_CAMERA: 'true' };

  const script = loadLogoCameraInitScript('teams', { ...on, [LOGO_CAMERA_IMAGE_ENV]: own });
  check('an image in the variable is the one loaded', !!script && script.includes(own) && !script.includes(shipped));
  const padded = loadLogoCameraInitScript('teams', { ...on, [LOGO_CAMERA_IMAGE_ENV]: `\n ${own} \n` });
  check('whitespace around it is ignored', !!padded && padded.includes(own));
  const blank = loadLogoCameraInitScript('teams', { ...on, [LOGO_CAMERA_IMAGE_ENV]: '  ' });
  check('an empty variable keeps the shipped logo', !!blank && blank.includes(shipped));
  check('the image alone turns no camera on', loadLogoCameraInitScript('teams', { [LOGO_CAMERA_IMAGE_ENV]: own }) === null);

  // A deployment that set its own picture must never show the shipped one by accident: a value
  // that is not a PNG means no camera. The value is a whole image, so it stays out of the log.
  for (const [name, value] of [
    ['text that is not base64', 'this is not an image !!'],
    ['base64 of something that is not a PNG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')],
  ] as const) {
    const warnings: string[] = [];
    const result = loadLogoCameraInitScript('teams', { ...on, [LOGO_CAMERA_IMAGE_ENV]: value }, DEFAULT_LOGO_CAMERA_IMAGE, (m) => warnings.push(m));
    check(`${name} installs no script, not the shipped logo`, result === null, 'got a script');
    check(
      'and says so once without repeating the value',
      warnings.length === 1 && warnings[0].includes(LOGO_CAMERA_IMAGE_ENV) && !warnings[0].includes(value),
      `got ${JSON.stringify(warnings)}`,
    );
  }
}

/** The picture a page sees is the deployment's own, at its own size. */
async function ownImagePageCases(): Promise<void> {
  console.log('own image on the page');
  const own = solidPng(64, 36, [200, 30, 30]).toString('base64');
  const script = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true', [LOGO_CAMERA_IMAGE_ENV]: own });
  if (!script) throw new Error('logo camera script missing');
  const stubbed = await stubbedPage(script);
  if (!stubbed) return;
  try {
    const result = await stubbed.page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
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
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        middle: Array.from(g.getImageData(video.videoWidth / 2, video.videoHeight / 2, 1, 1).data.slice(0, 3)),
      };
    });
    check('the camera has the own image\'s size', result.width === 64 && result.height === 36, `got ${result.width}x${result.height}`);
    const [r, g, b] = result.middle;
    check('the frame is the own image\'s colour', r > 150 && g < 90 && b < 90, `got ${result.middle}`);
  } finally {
    await stubbed.close();
  }
}

async function browserCases(): Promise<void> {
  console.log('page');
  const script = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true' });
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
      const camera = cameras[0] as InputDeviceInfo;
      const deviceCapabilities = camera.getCapabilities();
      const cameraJson = JSON.parse(JSON.stringify(camera));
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
      const trackCapabilities = track.getCapabilities();
      const trackConstraints = track.getConstraints();
      const trackLabel = track.label;
      track.stop();
      const audioOnly = await navigator.mediaDevices.getUserMedia({ video: false }).catch(() => null);
      return {
        cameras: cameras.length,
        isInputDeviceInfo: camera instanceof InputDeviceInfo,
        cameraJson,
        deviceCapabilities: {
          deviceId: deviceCapabilities.deviceId,
          width: deviceCapabilities.width?.max,
          height: deviceCapabilities.height?.max,
          frameRate: deviceCapabilities.frameRate?.max,
        },
        trackCapabilityDevice: trackCapabilities.deviceId,
        trackConstraintDevice: trackConstraints.deviceId,
        trackLabel,
        deviceLabel: camera.label,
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
    check('the camera is an InputDeviceInfo', result.isInputDeviceInfo);
    check(
      'the camera serializes like a device',
      result.cameraJson.deviceId === 'vexa-logo-camera' && result.cameraJson.kind === 'videoinput',
      `got ${JSON.stringify(result.cameraJson)}`,
    );
    check(
      'the camera reports its capabilities: the logo id, frame size and rate',
      result.deviceCapabilities.deviceId === 'vexa-logo-camera' &&
        result.deviceCapabilities.width === expected.width &&
        result.deviceCapabilities.height === expected.height &&
        result.deviceCapabilities.frameRate === LOGO_CAMERA_FPS,
      `got ${JSON.stringify(result.deviceCapabilities)}`,
    );
    check(
      'the track names the logo device in its capabilities, constraints and label',
      result.trackCapabilityDevice === 'vexa-logo-camera' &&
        result.trackConstraintDevice === 'vexa-logo-camera' &&
        result.trackLabel === result.deviceLabel,
      `got ${result.trackCapabilityDevice}, ${result.trackConstraintDevice}, "${result.trackLabel}" vs "${result.deviceLabel}"`,
    );
    check(
      'the camera has the logo frame size',
      result.width === expected.width && result.height === expected.height,
      `got ${result.width}x${result.height}, want ${expected.width}x${expected.height}`,
    );
    check('the stream runs at the logo rate', result.frameRate === LOGO_CAMERA_FPS, `got ${result.frameRate}`);
    check('the track reports the logo device', result.deviceId === 'vexa-logo-camera', `got ${result.deviceId}`);
    // The shipped frame is the icon on its own dark background, with a light notebook in the middle.
    // Which pixel of the icon is light depends on the artwork, so the middle row is searched for
    // one instead of a fixed point being read.
    check('the frame corner is the dark background', result.corner.every((c) => c < 80), `got ${result.corner}`);
    let lightPixels = 0;
    for (let i = 0; i < result.middleRow.length; i += 4) {
      if (result.middleRow[i] > 200 && result.middleRow[i + 1] > 200 && result.middleRow[i + 2] > 200) lightPixels++;
    }
    check('the middle of the frame shows the light notebook', lightPixels >= 20, `got ${lightPixels} light pixels in the middle row`);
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

/**
 * Stands in for the machine's devices, installed before the logo camera so the camera wraps it:
 * the microphone is a Web Audio track (no device needed, and every track handed out is kept so a
 * leak can be counted), a request for video fails as it does with no camera attached, the device
 * list carries one real camera, and stops of video tracks are counted.
 */
const DEVICE_STUB = `(() => {
  const md = navigator.mediaDevices;
  const probe = (window.__devices = { mics: [], videoStops: 0, failAudio: false });
  md.getUserMedia = async (constraints) => {
    if (constraints && constraints.video) throw new DOMException('Requested device not found', 'NotFoundError');
    if (probe.failAudio) throw new DOMException('Permission denied', 'NotAllowedError');
    const stream = new AudioContext().createMediaStreamDestination().stream;
    probe.mics.push(...stream.getAudioTracks());
    return stream;
  };
  const stop = MediaStreamTrack.prototype.stop;
  MediaStreamTrack.prototype.stop = function () {
    if (this.kind === 'video') probe.videoStops++;
    return stop.call(this);
  };
  const enumerate = md.enumerateDevices.bind(md);
  md.enumerateDevices = async () => [
    ...(await enumerate()),
    { deviceId: 'real-camera', groupId: 'real', kind: 'videoinput', label: 'Built-in camera' },
  ];
})();`;

/** A page with the device stub and then the given logo camera script; null where Chromium cannot launch. */
async function stubbedPage(script: string): Promise<{ page: Page; close: () => Promise<void> } | null> {
  const dataDir = mkdtempSync(join(tmpdir(), 'vexa-logo-camera-'));
  let context: BrowserContext;
  try {
    ({ context } = await launchPersistentBrowser({ dataDir, args: ['--use-fake-ui-for-media-stream'], headless: true }));
  } catch (error) {
    console.log(`  SKIP headless Chromium unavailable: ${(error as Error).message.split('\n')[0]}`);
    rmSync(dataDir, { recursive: true, force: true });
    return null;
  }
  await context.addInitScript(DEVICE_STUB);
  await context.addInitScript(script);
  await context.route(ORIGIN, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(ORIGIN);
  return {
    page,
    close: async () => {
      await context.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** What the camera does when a request cannot be met: it must fail as a camera would, and leave no microphone open. */
async function failureCases(): Promise<void> {
  console.log('requests that cannot be met');
  const script = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true' });
  if (!script) throw new Error('logo camera script missing');

  const good = await stubbedPage(script);
  if (!good) return;
  try {
    const result = await good.page.evaluate(async () => {
      const probe = (window as any).__devices;
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').map((d) => d.deviceId);

      let otherDevice = 'resolved';
      let otherConstraint = '';
      try {
        await navigator.mediaDevices.getUserMedia({ audio: true, video: { deviceId: { exact: 'real-camera' } } });
      } catch (error: any) {
        otherDevice = error.name;
        otherConstraint = error.constraint;
      }
      const micsAfterOtherDevice = probe.mics.filter((t: MediaStreamTrack) => t.readyState === 'live').length;

      let logoDevice = 'rejected';
      try {
        const byId = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: 'vexa-logo-camera' } } });
        const byList = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: ['real-camera', 'vexa-logo-camera'] } } });
        const preferred = await navigator.mediaDevices.getUserMedia({ video: { deviceId: 'real-camera' } });
        logoDevice = [byId, byList, preferred].map((s) => s.getVideoTracks()[0].getSettings().deviceId).join(',');
      } catch (error: any) {
        logoDevice = 'rejected ' + error.name;
      }

      probe.failAudio = true;
      const videoStopsBefore = probe.videoStops;
      let audioFailure = 'resolved';
      try {
        await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      } catch (error: any) {
        audioFailure = error.name;
      }
      return { cameras, otherDevice, otherConstraint, micsAfterOtherDevice, logoDevice, audioFailure, videoStops: probe.videoStops - videoStopsBefore };
    });
    check('the logo is the only camera listed, a real one included', result.cameras.join(',') === 'vexa-logo-camera', `got ${result.cameras}`);
    check(
      'another camera asked for by exact id is refused as over-constrained',
      result.otherDevice === 'OverconstrainedError' && result.otherConstraint === 'deviceId',
      `got ${result.otherDevice} on ${result.otherConstraint}`,
    );
    check('that refusal opens no microphone', result.micsAfterOtherDevice === 0, `got ${result.micsAfterOtherDevice} live`);
    check(
      'the logo camera is given by exact id, from a list of ids, and for a merely preferred id',
      result.logoDevice === 'vexa-logo-camera,vexa-logo-camera,vexa-logo-camera',
      `got ${result.logoDevice}`,
    );
    check('a microphone failure reaches the page as it is', result.audioFailure === 'NotAllowedError', `got ${result.audioFailure}`);
    check('and the logo track made for that request is stopped', result.videoStops === 1, `got ${result.videoStops} stops`);
  } finally {
    await good.close();
  }

  // A logo image that cannot be decoded: every request for the camera must fail as an unreadable
  // camera, however often the page retries, and never hold a microphone.
  const broken = await stubbedPage(logoCameraInitScript(Buffer.from('not a png')));
  if (!broken) return;
  try {
    const result = await broken.page.evaluate(async () => {
      const probe = (window as any).__devices;
      const errors: string[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
          errors.push('resolved');
        } catch (error: any) {
          errors.push(error.name);
        }
      }
      const liveMics = probe.mics.filter((t: MediaStreamTrack) => t.readyState === 'live').length;
      const audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getAudioTracks().length, () => -1);
      return { errors, liveMics, audioOnly };
    });
    check('an undecodable logo fails as an unreadable camera', result.errors.join(',') === 'NotReadableError,NotReadableError,NotReadableError', `got ${result.errors}`);
    check('three failed requests leave no microphone open', result.liveMics === 0, `got ${result.liveMics} live`);
    check('audio alone still works beside the broken camera', result.audioOnly === 1, `got ${result.audioOnly}`);
  } finally {
    await broken.close();
  }
}

async function main(): Promise<void> {
  switchCases();
  ownImageCases();
  await browserCases();
  await ownImagePageCases();
  await failureCases();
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
