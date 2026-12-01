/**
 * A still logo as the bot's camera, so its video tile shows the logo instead of the platform's
 * default avatar (BOT_LOGO_CAMERA=true).
 *
 * An anonymous Teams guest has no profile picture; the only image it can show is a video stream.
 * Chromium's --use-fake-device-for-media-stream would supply a camera but also replaces the
 * microphone with a tone generator, breaking the PulseAudio virtual_mic the speak path uses. So
 * only the camera is faked, in the page: enumerateDevices gains one videoinput, and a getUserMedia
 * call that asks for video gets a canvas track of the logo added to the real audio.
 *
 * A still image needs few pixels and frames: 640x360 at 5 fps cost about a third of the CPU of
 * 1280x720 at 15 fps in a live Teams measurement.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The logo frame shipped with the bot: src/ and dist/ both sit next to assets/. */
export const DEFAULT_LOGO_CAMERA_IMAGE = resolve(HERE, '../assets/logo-camera.png');

export const LOGO_CAMERA_FPS = 5;

export function logoCameraEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.BOT_LOGO_CAMERA || '').trim().toLowerCase() === 'true';
}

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
  const enumerate = md.enumerateDevices.bind(md);
  const getUserMedia = md.getUserMedia.bind(md);
  md.enumerateDevices = async () => {
    const devices = await enumerate();
    if (devices.some((d) => d.kind === 'videoinput')) return devices;
    const camera = { deviceId: DEVICE_ID, groupId: DEVICE_ID, kind: 'videoinput', label: 'Camera' };
    camera.toJSON = () => ({ ...camera });
    return [...devices, camera];
  };
  const logoTrack = async () => {
    const image = await bitmap;
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const g = canvas.getContext('2d');
    const draw = () => g.drawImage(image, 0, 0);
    draw();
    // A canvas stream only emits a frame when the canvas is drawn on; redraw at the stream's rate
    // so the track stays live rather than stalling on its first frame.
    const timer = setInterval(draw, Math.round(1000 / FPS));
    const track = canvas.captureStream(FPS).getVideoTracks()[0];
    track.addEventListener('ended', () => clearInterval(timer));
    const stop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); stop(); };
    const settings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...settings(), deviceId: DEVICE_ID });
    return track;
  };
  md.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.video) return getUserMedia(constraints);
    const stream = constraints.audio ? await getUserMedia({ audio: constraints.audio }) : new MediaStream();
    stream.addTrack(await logoTrack());
    return stream;
  };
})();`;
}

/** The init script to install, or null when the logo camera is off. */
export function loadLogoCameraInitScript(
  env: NodeJS.ProcessEnv = process.env,
  imagePath: string = DEFAULT_LOGO_CAMERA_IMAGE,
): string | null {
  if (!logoCameraEnabled(env)) return null;
  return logoCameraInitScript(readFileSync(imagePath));
}
