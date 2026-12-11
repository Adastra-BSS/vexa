/**
 * The Teams pre-join walk: how long it takes to get from the loaded page to the "Join now" click,
 * and that the launcher's "Continue" button and a camera that is on are still handled.
 *
 * Every second spent before "Join now" is a second the meeting waits for the bot, so a control
 * that is not on the page must cost a look, not a timeout.
 *
 * Fabricated page with its own clock, in the style of modals.test.ts - no browser, no live meeting.
 * A wait for something that is not on screen costs its whole timeout on that clock.
 *
 * Run: npx tsx src/msteams/join.test.ts
 */

import { joinMicrosoftTeams } from './join';
import { setHooks } from '../_host';

const CONTINUE = 'has-text("Continue")';
const JOIN_NOW = 'Join now';
const CAMERA_ON = 'Turn off camera';
const CAMERA_OFF = 'Turn on camera';
const NAME_INPUT = 'input[type="text"]';
const LOBBY = 'Someone will let you in shortly';

/** What is on screen, as fragments a selector must contain to resolve as visible. */
function fakePage(onScreen: string[]): any {
  const page: any = { clockMs: 0, clicks: [] as string[], joinClickedAtMs: null as number | null, onScreen };
  const visible = (selector: string) => page.onScreen.some((fragment: string) => selector.includes(fragment));
  const absent = (timeout?: number) => {
    page.clockMs += timeout ?? 30_000;
    throw new Error('Timeout: element not found');
  };
  page.locator = (selector: string) => {
    const locator: any = {
      first: () => locator,
      isVisible: async () => visible(selector),
      waitFor: async (options?: { timeout?: number }) => { if (!visible(selector)) absent(options?.timeout); },
      click: async (options?: { timeout?: number }) => {
        if (!visible(selector)) absent(options?.timeout);
        page.clicks.push(selector);
        if (selector.includes(CONTINUE)) page.onScreen = [JOIN_NOW, NAME_INPUT];
        if (selector.includes(JOIN_NOW)) {
          page.joinClickedAtMs ??= page.clockMs;
          page.onScreen = [LOBBY];
        }
      },
      fill: async () => {},
      getAttribute: async () => null,
    };
    return locator;
  };
  page.goto = async () => {};
  page.url = () => 'https://teams.microsoft.com/light-meetings/launch';
  page.waitForTimeout = async (ms: number) => { page.clockMs += ms; };
  page.evaluate = async () => undefined;
  page.keyboard = { press: async () => {} };
  return page;
}

const MEETING_URL = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0';

async function join(onScreen: string[]): Promise<any> {
  const page = fakePage(onScreen);
  await joinMicrosoftTeams(page, MEETING_URL, 'Notetaker', {});
  return page;
}

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} ${detail}`); failed++; }
}

(async () => {
  setHooks({ onState: () => {} });
  const quiet = console.log;
  const silently = async (run: () => Promise<any>) => {
    console.log = () => {};
    try { return await run(); } finally { console.log = quiet; }
  };

  console.log('\n=== Teams pre-join walk ===');

  // The light-meetings page: no launcher, no camera toggle (the bot has no camera).
  const direct = await silently(() => join([JOIN_NOW, NAME_INPUT]));
  check(
    'a pre-join screen with no launcher and no camera toggle is joined within 2s of waits',
    direct.joinClickedAtMs !== null && direct.joinClickedAtMs <= 2000,
    `(joined after ${direct.joinClickedAtMs}ms)`,
  );

  const launcher = await silently(() => join([CONTINUE]));
  check('a launcher page: "Continue" is clicked', launcher.clicks.filter((s: string) => s.includes(CONTINUE)).length === 1);
  check('a launcher page: "Join now" follows', launcher.joinClickedAtMs !== null);
  check(
    'a launcher page costs no timeout either',
    launcher.joinClickedAtMs !== null && launcher.joinClickedAtMs <= 3000,
    `(joined after ${launcher.joinClickedAtMs}ms)`,
  );

  const cameraOn = await silently(() => join([JOIN_NOW, NAME_INPUT, CAMERA_ON]));
  const cameraClick = cameraOn.clicks.findIndex((s: string) => s.includes(CAMERA_ON));
  const joinClick = cameraOn.clicks.findIndex((s: string) => s.includes(JOIN_NOW));
  check('a camera that is on is turned off before joining', cameraClick !== -1 && cameraClick < joinClick);

  const cameraOff = await silently(() => join([JOIN_NOW, NAME_INPUT, CAMERA_OFF]));
  check('a camera that is off is left alone', !cameraOff.clicks.some((s: string) => s.includes('camera')));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
