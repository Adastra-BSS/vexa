/**
 * A still logo as the bot's camera, so its video tile shows the logo instead of the platform's
 * default avatar (BOT_LOGO_CAMERA=true). The picture is the one shipped in assets/, or the
 * deployment's own (BOT_LOGO_CAMERA_IMAGE).
 *
 * A guest in a Teams or Google Meet call has no profile picture; the only image it can show is a
 * video stream. The script is installed for the platforms whose join flow then leaves the camera
 * on (LOGO_CAMERA_PLATFORMS in @vexa/join), and for no other.
 * Chromium's --use-fake-device-for-media-stream would supply a camera but also replaces the
 * microphone with a tone generator, breaking the PulseAudio virtual_mic the speak path uses. So
 * only the camera is faked, in the page: enumerateDevices offers one videoinput, the logo, and a
 * getUserMedia call that asks for video gets a canvas track of the logo added to the real audio.
 *
 * A still image needs few pixels and frames: 640x360 at 5 fps cost about a third of the CPU of
 * 1280x720 at 15 fps in a live Teams measurement.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOGO_CAMERA_PLATFORMS, keepsCameraOnForLogo, logoCameraEnabled } from '@vexa/join';
import type { Platform } from './config.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The logo frame shipped with the bot: src/ and dist/ both sit next to assets/. */
export const DEFAULT_LOGO_CAMERA_IMAGE = resolve(HERE, '../assets/logo-camera.png');

/**
 * A deployment's own picture in place of the shipped logo: a whole PNG as base64. It travels as
 * an env variable because that is the one channel the runtime has to every bot it spawns, on
 * Kubernetes and Docker alike. Empty or unset keeps the shipped logo.
 */
export const LOGO_CAMERA_IMAGE_ENV = 'BOT_LOGO_CAMERA_IMAGE';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const LOGO_CAMERA_FPS = 5;

// The switch and the platforms it acts on belong to the join flows, which have to leave the camera
// on wherever this script installs one; both are read from there so the two cannot disagree.
export { LOGO_CAMERA_PLATFORMS, logoCameraEnabled };

/**
 * The init script for a PNG. The image travels inside the script as base64 and is decoded with
 * createImageBitmap from a Blob: no <img> load, so the meeting page's img-src policy cannot block it.
 */
export function logoCameraInitScript(png: Buffer, fps: number = LOGO_CAMERA_FPS): string {
  return `(() => {
  const md = navigator.mediaDevices;
  if (!md || md.__vexaLogoCamera) return;
  md.__vexaLogoCamera = true;
  const DEVICE_ID = 'vexa-logo-camera';
  const PNG_BASE64 = ${JSON.stringify(png.toString('base64'))};
  const FPS = ${Number(fps)};
  const bytes = Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0));
  const bitmap = createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  // An image that cannot be decoded is reported to whoever asks for the camera; without a handler
  // here it would also surface in the page as an unhandled rejection before anyone has asked.
  bitmap.catch(() => {});
  const enumerate = md.enumerateDevices.bind(md);
  const getUserMedia = md.getUserMedia.bind(md);
  const LABEL = 'Camera';
  // The frame size, known once the logo is decoded; the camera's capabilities report it.
  let size = null;
  bitmap.then((image) => { size = { width: image.width, height: image.height }; }, () => {});
  const range = (value) => ({ min: value, max: value });
  const deviceCapabilities = () => ({
    deviceId: DEVICE_ID,
    groupId: DEVICE_ID,
    facingMode: [],
    ...(size ? { width: range(size.width), height: range(size.height), aspectRatio: range(size.width / size.height) } : {}),
    frameRate: range(FPS),
  });
  // The camera entry is an InputDeviceInfo, as a real one is: pages call getCapabilities() on a
  // videoinput and check its type. The native getters read internal slots this object does not
  // have, so every field is an own property shadowing them.
  const cameraInfo = () => {
    const proto = (window.InputDeviceInfo || window.MediaDeviceInfo || Object).prototype;
    const camera = Object.create(proto);
    const fields = { deviceId: DEVICE_ID, groupId: DEVICE_ID, kind: 'videoinput', label: LABEL };
    for (const [name, value] of Object.entries(fields)) {
      Object.defineProperty(camera, name, { value, enumerable: true });
    }
    Object.defineProperty(camera, 'getCapabilities', { value: deviceCapabilities });
    Object.defineProperty(camera, 'toJSON', { value: () => ({ ...fields }) });
    return camera;
  };
  // The logo is the only camera the page is offered. A real one listed beside it could be picked
  // by its id, and a request for it cannot be met: the bot's picture is the logo.
  md.enumerateDevices = async () => {
    const devices = (await enumerate()).filter((d) => d.kind !== 'videoinput');
    return [...devices, cameraInfo()];
  };
  // One canvas and one redraw timer for the whole page, started on first use and never stopped.
  // A canvas stream only emits a frame when the canvas is drawn on, so the redraw is what keeps
  // every track live, copies of a stopped track included. Redrawing a frame this small a few
  // times a second costs too little to be worth counting users.
  let frames = null;
  const logoCanvas = () => {
    if (!frames) {
      frames = bitmap.then((image) => {
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const g = canvas.getContext('2d');
        // The count is read by the video send statistics, to tell a page that stopped redrawing
        // from a stream that stalled further on.
        const draw = () => {
          g.drawImage(image, 0, 0);
          md.__vexaLogoCameraDraws = (md.__vexaLogoCameraDraws || 0) + 1;
        };
        draw();
        setInterval(draw, Math.round(1000 / FPS));
        return canvas;
      });
    }
    return frames;
  };
  // A page matches a track to the camera it chose by the track's deviceId, capabilities or label.
  // Copies are new track objects, so the same identity is put on them too, however deep the
  // copying goes.
  const asLogoCamera = (track) => {
    const settings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...settings(), deviceId: DEVICE_ID, groupId: DEVICE_ID });
    const capabilities = track.getCapabilities ? track.getCapabilities.bind(track) : () => ({});
    track.getCapabilities = () => ({ ...capabilities(), deviceId: DEVICE_ID, groupId: DEVICE_ID });
    const constraints = track.getConstraints.bind(track);
    track.getConstraints = () => ({ ...constraints(), deviceId: DEVICE_ID });
    Object.defineProperty(track, 'label', { get: () => LABEL, configurable: true });
    const clone = track.clone.bind(track);
    track.clone = () => asLogoCamera(clone());
    return track;
  };
  // Copying a stream copies its tracks natively, without going through track.clone().
  const withLogoCopies = (stream) => {
    const clone = stream.clone.bind(stream);
    stream.clone = () => {
      const copy = clone();
      copy.getVideoTracks().forEach(asLogoCamera);
      return withLogoCopies(copy);
    };
    return stream;
  };
  // Every request gets a track of its own, so one caller stopping its track ends no one else's.
  const logoTrack = async () => asLogoCamera((await logoCanvas()).captureStream(FPS).getVideoTracks()[0]);
  // The device ids a request insists on, or null when it names none or only prefers one.
  const exactDeviceIds = (video) => {
    const id = video && typeof video === 'object' ? video.deviceId : undefined;
    const exact = id && typeof id === 'object' && !Array.isArray(id) ? id.exact : undefined;
    return exact === undefined ? null : [].concat(exact);
  };
  // A request for video fails the way a camera fails, so the page can tell what went wrong:
  // over-constrained when it insists on another device, unreadable when the logo cannot be drawn.
  // The frame has one size and rate, so width, height and frameRate constraints are not applied:
  // a page that asks for 720p gets the logo frame rather than no camera.
  md.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.video) return getUserMedia(constraints);
    const wanted = exactDeviceIds(constraints.video);
    if (wanted && !wanted.includes(DEVICE_ID)) throw new OverconstrainedError('deviceId', 'Requested device not found');
    // The logo before the microphone: a request that fails here has opened nothing to leave open.
    let video;
    try {
      video = await logoTrack();
    } catch (error) {
      throw new DOMException('Could not start video source', 'NotReadableError');
    }
    let stream;
    try {
      stream = constraints.audio ? await getUserMedia({ audio: constraints.audio }) : new MediaStream();
    } catch (error) {
      video.stop();
      throw error;
    }
    stream.addTrack(video);
    return withLogoCopies(stream);
  };
})();`;
}

/**
 * The picture for a meeting on this platform, or null when it gets no logo camera.
 * A picture that cannot be used means no camera, never a failed launch: the join then reports
 * that the pre-join screen offers no camera, and the bot joins without a picture. That holds for
 * the deployment's own image too. It does not fall back to the shipped logo, which would put
 * another brand's picture on a bot whose deployment asked for its own.
 */
export function loadLogoPicture(
  platform: Platform,
  env: NodeJS.ProcessEnv = process.env,
  imagePath: string = DEFAULT_LOGO_CAMERA_IMAGE,
  warn: (m: string) => void = (m) => console.warn(m),
): Buffer | null {
  if (!keepsCameraOnForLogo(platform, env)) return null;
  const own = (env[LOGO_CAMERA_IMAGE_ENV] || '').trim();
  if (own) {
    // Buffer.from never rejects base64, it skips what it cannot read, so the PNG signature is
    // what tells an image from anything else. The value is a whole image: only its size is logged.
    const png = Buffer.from(own, 'base64');
    if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      warn(`[LogoCamera] ${LOGO_CAMERA_IMAGE_ENV} (${own.length} characters) is not a base64 PNG, joining without a camera`);
      return null;
    }
    return png;
  }
  try {
    return readFileSync(imagePath);
  } catch (error) {
    warn(`[LogoCamera] logo image ${imagePath} unreadable, joining without a camera: ${(error as Error).message}`);
    return null;
  }
}

/** The init script that makes the picture the camera of a web client's page, or null without one. */
export function loadLogoCameraInitScript(...args: Parameters<typeof loadLogoPicture>): string | null {
  const png = loadLogoPicture(...args);
  return png && logoCameraInitScript(png);
}
