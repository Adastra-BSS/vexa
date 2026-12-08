/**
 * The Teams desktop client as the bot's browser (BOT_TEAMS_CLIENT=desktop).
 *
 * The desktop app is the Teams web app inside WebView2, served from a build pinned in the image
 * (Dockerfile.desktop), so the client changes only when the image does. It runs under Wine. The
 * bot starts it on the meeting's `msteams:` deep link, which opens the guest pre-join directly,
 * and drives the WebView2 page over DevTools exactly like its own Chromium page: the join, chat,
 * speaker and roster code is the same.
 *
 * What differs: media is the app's native engine, not browser WebRTC. The meeting is heard on the
 * PulseAudio sink only (BOT_AUDIO_SOURCE=sink), page audio taps find nothing, and video arrives
 * decoded in the window, so the screen recording can carry it.
 */
import { spawn, execFile, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import { connectOverCdp, type BrowserContext, type Page } from '@vexa/remote-browser';
import type { Invocation } from './config.js';
import type { BrowserSession } from './capture-bridge.js';

export const TEAMS_CLIENT_ENV = 'BOT_TEAMS_CLIENT';

/** True when this bot joins its Teams meeting through the desktop client. */
export function usesDesktopTeams(inv: Pick<Invocation, 'platform'>, env: NodeJS.ProcessEnv = process.env): boolean {
  return inv.platform === 'teams' && env[TEAMS_CLIENT_ENV]?.trim().toLowerCase() === 'desktop';
}

/**
 * The desktop client's deep link for a Teams join URL: the same path and query on the `msteams:`
 * scheme. Only teams.microsoft.com links have one; anything else is refused rather than guessed.
 */
export function teamsDeepLink(meetingUrl: string): string {
  const url = new URL(meetingUrl);
  if (url.hostname !== 'teams.microsoft.com') throw new Error(`no desktop deep link for ${url.hostname} meeting links`);
  return `msteams:${url.pathname}${url.search}`;
}

/** The pre-join window's page title; after "Join now" the same page takes the meeting's title. */
export const PREJOIN_TITLE_PREFIX = 'Meeting join';

/** Paths and ports fixed by the image (Dockerfile.desktop). */
export interface DesktopTeamsLayout {
  teamsDir: string;
  teamsExe: string;
  devtoolsPort: number;
  browserUtilsPath: string;
  display: { width: number; height: number };
}

export function desktopLayoutFrom(env: NodeJS.ProcessEnv = process.env): DesktopTeamsLayout {
  const [width, height] = (env.VIDEO_RESOLUTION || '1920x1080').split('x').map(Number);
  return {
    teamsDir: env.TEAMS_DIR || `${env.WINEPREFIX || '/home/bot/.wine'}/drive_c/teams`,
    teamsExe: 'C:\\teams\\ms-teams.exe',
    devtoolsPort: Number(env.TEAMS_DEVTOOLS_PORT || 9222),
    browserUtilsPath: env.VEXA_BROWSER_UTILS_PATH ?? '/app/browser-utils.global.js',
    display: { width: width || 1920, height: height || 1080 },
  };
}

const START_TIMEOUT_MS = 180_000;

function run(cmd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (e, out) => (e ? reject(e) : resolve(out)));
  });
}

/**
 * Wait until the DevTools endpoint lists the pre-join window. The bot attaches only after that:
 * a Playwright connection made earlier, while the app shows just its main window, receives the
 * meeting window's page event but never lists that page in `context.pages()`, while a connection
 * made once the window exists lists it.
 */
async function waitForPrejoinTarget(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let titles: string[] = [];
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await res.json()) as Array<{ type: string; title: string }>;
      titles = targets.filter((t) => t.type === 'page').map((t) => t.title);
      if (titles.some((t) => t.startsWith(PREJOIN_TITLE_PREFIX))) return;
    } catch { /* WebView2 not up yet */ }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`the Teams pre-join window did not open within ${timeoutMs} ms (pages: ${titles.join(' | ') || 'none'})`);
}

/** The page of the meeting window: the one showing the pre-join, found by its title. */
async function findMeetingPage(context: BrowserContext, timeoutMs: number): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const page of context.pages()) {
      const title = await page.title().catch(() => '');
      if (title.startsWith(PREJOIN_TITLE_PREFIX)) return page;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  const titles = await Promise.all(context.pages().map((p) => p.title().catch(() => '?')));
  throw new Error(`the Teams pre-join window did not open within ${timeoutMs} ms (pages: ${titles.join(' | ') || 'none'})`);
}

/**
 * Size the meeting window to the whole display, so the screen recording (an x11grab of the
 * display) is the meeting. Teams opens it at a fraction of the screen, offset from the corner.
 */
async function fitMeetingWindow(display: DesktopTeamsLayout['display'], log: (m: string) => void): Promise<void> {
  try {
    const ids = (await run('xdotool', ['search', '--name', `^${PREJOIN_TITLE_PREFIX}`])).split('\n').filter(Boolean);
    for (const id of ids) {
      await run('xdotool', ['windowmove', id, '0', '0', 'windowsize', id, String(display.width), String(display.height)]);
    }
    log(`desktop-teams: meeting window fitted to ${display.width}x${display.height} (${ids.length} window(s))`);
  } catch (e) {
    log(`desktop-teams: could not fit the meeting window: ${String(e)}`);
  }
}

/**
 * Install the bot's page-side code on a page that is already loaded. The Chromium bot does this
 * with init scripts before its first navigation; here the app navigated long before the bot
 * attached, so the bundle is evaluated into the live document as well. Evaluation goes through
 * DevTools, which the page's content security policy does not apply to.
 */
async function installPageCode(context: BrowserContext, page: Page, layout: DesktopTeamsLayout, inv: Invocation): Promise<void> {
  const voiceGate = `window.__vexa_voice_agent_enabled = ${!!inv.voiceAgentEnabled};`;
  const bundle = await fs.promises.readFile(layout.browserUtilsPath, 'utf8');
  await context.addInitScript(voiceGate);
  await context.addInitScript(bundle);
  await page.evaluate(voiceGate);
  await page.evaluate(bundle);
  await context.exposeFunction('logBot', (m: string) => console.log(`[page] ${m}`)).catch(() => { /* already registered */ });
  page.on('console', (msg) => {
    const t = msg.text();
    if (/perspeaker|capture|vexabrowser|error|fail/i.test(t)) console.log(`[page-console:${msg.type()}] ${t}`);
  });
}

/**
 * Start Teams on the meeting's deep link and hand back its meeting window as the bot's page.
 * The join flow then finds the pre-join already open (see `openMeeting`).
 */
export async function launchDesktopTeams(
  inv: Invocation,
  env: NodeJS.ProcessEnv = process.env,
  log: (m: string) => void = (m) => console.log(`[bot] ${m}`),
): Promise<BrowserSession & { openMeeting: (page: Page) => Promise<void> }> {
  const layout = desktopLayoutFrom(env);
  const link = teamsDeepLink(inv.meetingUrl ?? '');
  const startedAt = Date.now();
  const teams: ChildProcess = spawn('wine', [layout.teamsExe, link], {
    cwd: layout.teamsDir,
    env: { ...env, WINEDEBUG: env.WINEDEBUG || '-all' },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  });
  teams.stderr?.on('data', (d: Buffer) => {
    for (const line of d.toString().split('\n')) if (/err:|Unhandled|Unimplemented/.test(line)) log(`desktop-teams: wine: ${line.trim().slice(0, 300)}`);
  });
  teams.on('exit', (code) => log(`desktop-teams: launcher process exited (code ${code})`));
  log(`desktop-teams: started Teams on the meeting deep link`);

  await waitForPrejoinTarget(layout.devtoolsPort, START_TIMEOUT_MS);
  log(`desktop-teams: pre-join window open after ${Date.now() - startedAt} ms`);
  const { context, detach } = await connectOverCdp({ endpoint: `http://127.0.0.1:${layout.devtoolsPort}`, timeoutMs: 30_000 });
  const page = await findMeetingPage(context, 30_000);
  log(`desktop-teams: attached to the pre-join page after ${Date.now() - startedAt} ms`);
  await installPageCode(context, page, layout, inv);
  await fitMeetingWindow(layout.display, log);

  return {
    context,
    page,
    // The app opened the meeting at launch; each join attempt finds the pre-join on this page.
    async openMeeting() { /* already on the pre-join */ },
    async close() {
      await detach().catch(() => { /* best-effort */ });
      // wineserver -k ends every Windows process of this prefix: Teams, its media engine, WebView2.
      await run('wineserver', ['-k']).catch(() => { /* already gone */ });
      if (teams.exitCode === null) teams.kill('SIGKILL');
    },
  };
}
