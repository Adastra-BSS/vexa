/**
 * The lobby that asks "Continue as guest" before it shows the name field (Attend dev-rukhun,
 * 2026-12-08, Vexa meetings 8bab070c and 25): the page read "Continue as guest | Or sign in to
 * join", had no name field, and the bot waited out its two minutes for one. The same link in
 * another browser showed the name field at once, so both lobbies have to work.
 *
 * Run: npx tsx src/googlemeet/guest-gate.test.ts
 */

import { GUEST_GATE_RECLICK_MS, MeetTurnedAwayError, waitForAnySelector } from './join';
import { googleContinueAsGuestSelectors } from './selectors';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

const MEETING = 'https://meet.google.com/jqv-rxqe-urw?hl=en';

/** The part of a Playwright page the selector waits touch; `visible` lists the selectors that show. */
function fakePage(visible: string[]) {
  const page = {
    visible,
    url: () => MEETING,
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => page.visible.includes(sel),
        elementHandle: async () => (page.visible.includes(sel) ? { selector: sel } : null),
      }),
      innerText: async () => '',
    }),
    waitForTimeout: async (_ms: number) => { await new Promise((r) => setTimeout(r, 1)); },
    screenshot: async (_o: any) => {},
    evaluate: async (_fn: any) => ({ lang: 'en', nav: 'en-US' }),
  };
  return page;
}

async function endOf(wait: () => Promise<{ selector: string }>): Promise<string> {
  try { return `found ${(await wait()).selector}`; }
  catch (e: any) { return e instanceof MeetTurnedAwayError ? 'turned away' : String(e?.message || e).slice(0, 16); }
}

async function main() {
  console.log('a lobby step in the way of the name field');
  {
    const page = fakePage(['#guest']);
    const clicked: string[] = [];
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async (h: any) => { clicked.push(h.selector); page.visible = ['#name']; } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 2000, 'name input', undefined, gate));
    check('the button is clicked and the name field that follows is found', [ended, clicked], ['found #name', ['#guest']]);
  }
  {
    const page = fakePage(['#name', '#guest']);
    let clicks = 0;
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async () => { clicks++; } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 2000, 'name input', undefined, gate));
    check('a lobby that already shows the name field is left alone', [ended, clicks], ['found #name', 0]);
  }
  {
    const page = fakePage([]);
    let clicks = 0;
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async () => { clicks++; } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 30, 'name input', undefined, gate));
    check('a lobby without the button waits as before', [ended, clicks], ['Could not locate', 0]);
  }
  {
    // The page needs a moment to swap the button for the name field.
    const page = fakePage(['#guest']);
    let clicks = 0;
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async () => { clicks++; } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 60, 'name input', undefined, gate));
    check('a button still showing is not clicked again straight away', [ended, clicks, GUEST_GATE_RECLICK_MS >= 3000], ['Could not locate', 1, true]);
  }
  {
    const page = fakePage(['#guest']);
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async () => { throw new Error('detached'); } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 30, 'name input', undefined, gate));
    check('a click that fails does not end the wait', ended, 'Could not locate');
  }
  {
    const page = fakePage(['#guest']);
    let clicks = 0;
    const gate = { selectors: ['#guest'], label: 'Continue as guest', click: async () => { clicks++; } };
    const ended = await endOf(() => waitForAnySelector(page as any, ['#name'], 2000, 'name input', async () => true, gate));
    check('nothing is clicked on a page Google has turned the bot away to', [ended, clicks], ['turned away', 0]);
  }

  console.log('googleContinueAsGuestSelectors');
  check('the button is matched by its text, as a button or an element acting as one',
    googleContinueAsGuestSelectors,
    ['button:has-text("Continue as guest")', '[role="button"]:has-text("Continue as guest")']);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main();
