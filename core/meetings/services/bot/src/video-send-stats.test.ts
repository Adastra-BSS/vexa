/**
 * The video send statistics reporter, in a real Chromium.
 *
 * Two peer connections in one page stand in for the bot and the meeting: one sends the logo
 * camera, the other receives it. The reporter must describe the sending connection in numbers
 * that tell a stalled source from a stalled encoder from a healthy stream, in one line per look
 * however many video slots the connection holds, say nothing about a connection that sends no
 * video, and keep reporting at the same pace for as long as the connection lives. Where headless
 * Chromium cannot launch the browser part SKIPS LOUDLY with exit 0, as logo-camera.test.ts does.
 * Run: npx tsx src/video-send-stats.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchPersistentBrowser, type BrowserContext } from '@vexa/remote-browser';
import { loadLogoCameraInitScript } from './logo-camera.js';
import { VIDEO_SEND_STATS_PREFIX, videoSendStatsInitScript } from './video-send-stats.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

// getUserMedia needs a secure context, which about:blank and data: pages are not.
const ORIGIN = 'https://video-send-stats.test/';

type Report = Record<string, unknown>;

/** A page with the logo camera and the reporter installed, and every report it prints. */
async function reportingPage(
  script: string,
): Promise<{ page: ReturnType<BrowserContext['pages']>[number]; reports: Report[]; close: () => Promise<void> } | null> {
  const logoCamera = loadLogoCameraInitScript('teams', { BOT_LOGO_CAMERA: 'true' });
  if (!logoCamera) throw new Error('logo camera script missing');
  const dataDir = mkdtempSync(join(tmpdir(), 'vexa-video-send-stats-'));
  let context: BrowserContext;
  try {
    // Two connections in one page find each other by their local addresses. Chromium hides those
    // behind mDNS names, which a machine without an mDNS responder cannot resolve.
    const args = ['--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'];
    ({ context } = await launchPersistentBrowser({ dataDir, args, headless: true }));
  } catch (error) {
    console.log(`  SKIP headless Chromium unavailable: ${(error as Error).message.split('\n')[0]}`);
    rmSync(dataDir, { recursive: true, force: true });
    return null;
  }
  await context.addInitScript(logoCamera);
  await context.addInitScript(script);
  await context.route(ORIGIN, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
  const page = context.pages()[0] ?? (await context.newPage());
  const reports: Report[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (text.startsWith(VIDEO_SEND_STATS_PREFIX)) reports.push(JSON.parse(text.slice(VIDEO_SEND_STATS_PREFIX.length)));
  });
  await page.goto(ORIGIN);
  return {
    page,
    reports,
    close: async () => {
      await context.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function sendingCases(): Promise<void> {
  console.log('a connection that sends the logo');
  const opened = await reportingPage(videoSendStatsInitScript({ intervalMs: 300 }));
  if (!opened) return;
  const { page, reports, close } = opened;
  try {
    const linked = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const sender = new RTCPeerConnection();
      const receiver = new RTCPeerConnection();
      sender.addTrack(stream.getVideoTracks()[0], stream);
      // A meeting page holds more video slots than it uses: Teams keeps nine and sends on one.
      sender.addTransceiver('video', { direction: 'sendonly' });
      sender.addTransceiver('video', { direction: 'sendonly' });
      // Each side's candidates travel inside its description, so none can arrive before the
      // description it belongs to.
      await sender.setLocalDescription(await sender.createOffer());
      await new Promise<void>((r) => (sender.iceGatheringState === 'complete' ? r() : (sender.onicegatheringstatechange = () => sender.iceGatheringState === 'complete' && r())));
      await receiver.setRemoteDescription(sender.localDescription!);
      await receiver.setLocalDescription(await receiver.createAnswer());
      await new Promise<void>((r) => (receiver.iceGatheringState === 'complete' ? r() : (receiver.onicegatheringstatechange = () => receiver.iceGatheringState === 'complete' && r())));
      await sender.setRemoteDescription(receiver.localDescription!);
      (window as unknown as { __sender: RTCPeerConnection }).__sender = sender;
      await new Promise((r) => setTimeout(r, 3000));
      return sender.connectionState === 'connected';
    });

    const sending = reports.filter((r) => r.conn !== 'closed');
    const first = sending[0] ?? {};
    const last = sending[sending.length - 1] ?? {};
    check('the sending connection is reported', sending.length >= 2, `got ${reports.length} report(s)`);
    check('only the sending connection is reported', new Set(reports.map((r) => r.pc)).size === 1, `got ${JSON.stringify(reports.map((r) => r.pc))}`);
    // Three seconds of looks 300 ms apart: ten or so lines, where a line per slot would give thirty.
    check('a look is one line, however many slots the connection holds', sending.length <= 14, `got ${sending.length} lines`);
    check('it says how many slots there are', last.slots === 3, `got ${last.slots}`);
    check('it counts the frames the logo camera drew', Number(last.draws) >= 5, `got ${last.draws}`);
    check('it counts the frames the source delivered', Number(last.source_frames) >= 5, `got ${last.source_frames}`);
    check('those counts grow from one report to the next', Number(last.draws) > Number(first.draws), `got ${first.draws} then ${last.draws}`);
    check('it says what limits the quality', typeof last.limit === 'string', `got ${JSON.stringify(last.limit)}`);
    check('it counts the key frame requests', typeof last.pli === 'number' && typeof last.fir === 'number', `got pli=${last.pli} fir=${last.fir}`);
    check('it gives the connection\'s age', Number(last.age_s) >= 1, `got ${last.age_s}`);
    // Nothing is encoded until the two connections reach each other, which needs UDP between
    // local addresses. Where that is closed off the reports still come, with nothing sent.
    if (linked) {
      check('it says the connection is up', last.conn === 'connected', `got ${last.conn}`);
      check('it counts the frames encoded', Number(last.encoded) >= 5, `got ${last.encoded}`);
      check('it counts the frames sent', Number(last.sent) >= 5, `got ${last.sent}`);
      check('it counts the key frames', Number(last.key) >= 1, `got ${last.key}`);
      check('it counts the bytes sent', Number(last.bytes) > 0, `got ${last.bytes}`);
      check('it gives the size sent', Number(last.w) > 0 && Number(last.h) > 0, `got ${last.w}x${last.h}`);
      check('the frames sent grow from one report to the next', Number(last.sent) > Number(first.sent), `got ${first.sent} then ${last.sent}`);
    } else {
      console.log('  SKIP the two connections could not reach each other here: the checks on encoded and sent frames did not run');
      check('a connection that is not up is reported as sending nothing', last.conn !== 'connected' && Number(last.sent) === 0, `got ${last.conn}, sent=${last.sent}`);
    }

    const before = reports.length;
    await page.evaluate(async () => {
      (window as unknown as { __sender: RTCPeerConnection }).__sender.close();
      await new Promise((r) => setTimeout(r, 1500));
    });
    const after = reports.slice(before);
    check('a closed connection is reported once', after.filter((r) => r.conn === 'closed').length === 1, `got ${JSON.stringify(after.map((r) => r.conn))}`);
    check('and then no more', after[after.length - 1]?.conn === 'closed', `got ${JSON.stringify(after.map((r) => r.conn))}`);
  } finally {
    await close();
  }
}

async function silentCases(): Promise<void> {
  console.log('a connection that sends no video');
  const opened = await reportingPage(videoSendStatsInitScript({ intervalMs: 300 }));
  if (!opened) return;
  const { page, reports, close } = opened;
  try {
    await page.evaluate(async () => {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      a.createDataChannel('chat');
      await a.setLocalDescription(await a.createOffer());
      await new Promise<void>((r) => (a.iceGatheringState === 'complete' ? r() : (a.onicegatheringstatechange = () => a.iceGatheringState === 'complete' && r())));
      await b.setRemoteDescription(a.localDescription!);
      await b.setLocalDescription(await b.createAnswer());
      await new Promise<void>((r) => (b.iceGatheringState === 'complete' ? r() : (b.onicegatheringstatechange = () => b.iceGatheringState === 'complete' && r())));
      await a.setRemoteDescription(b.localDescription!);
      await new Promise((r) => setTimeout(r, 1500));
      a.close();
      b.close();
      await new Promise((r) => setTimeout(r, 700));
    });
    check('nothing is reported, its closing included', reports.length === 0, `got ${JSON.stringify(reports)}`);
  } finally {
    await close();
  }
}

async function cadenceCases(): Promise<void> {
  console.log('how often');
  // A stall can come at any minute of a call, so an old connection is looked at as often as a
  // new one: three seconds of looks 250 ms apart are about twelve lines.
  const opened = await reportingPage(videoSendStatsInitScript({ intervalMs: 250 }));
  if (!opened) return;
  const { page, reports, close } = opened;
  try {
    await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const sender = new RTCPeerConnection();
      const receiver = new RTCPeerConnection();
      sender.addTrack(stream.getVideoTracks()[0], stream);
      // A slot has statistics only once both sides have agreed on it.
      await sender.setLocalDescription(await sender.createOffer());
      await receiver.setRemoteDescription(sender.localDescription!);
      await receiver.setLocalDescription(await receiver.createAnswer());
      await sender.setRemoteDescription(receiver.localDescription!);
      await new Promise((r) => setTimeout(r, 3000));
    });
    check('every look is reported, for as long as the connection lives', reports.length >= 9, `got ${reports.length}`);
    const ages = reports.map((r) => Number(r.age_s));
    check('the reports keep coming to the end', ages[ages.length - 1] >= 2, `got ages ${JSON.stringify(ages)}`);
  } finally {
    await close();
  }
}

async function main(): Promise<void> {
  await sendingCases();
  await silentCases();
  await cadenceCases();
  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall video send statistics checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
