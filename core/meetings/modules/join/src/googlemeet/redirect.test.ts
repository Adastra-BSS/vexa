/**
 * Google turning the bot away at the door (Attend meetings 52, 63, 66 and 72, 2026-11-09/10): the
 * page left the meeting for "You can't join this video call" and then the product page
 * (workspace.google.com/products/meet), and the bot spent its whole join budget looking for a Join
 * button there. A later try on the same link got in, so the link is opened again before giving up.
 *
 * Run: npx tsx src/googlemeet/redirect.test.ts
 */

import {
  AuthSessionError, MEET_REDIRECT_RETRIES, joinSignedInOrAsGuest, MeetTurnedAwayError, isGoogleSignInPage, isOffTheMeeting, waitForAnySelector,
  waitForLobbyCta, withMeetLinkRetry,
} from './join';
import { googleAuthJoinCtaSelectors } from './selectors';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

const MEETING = 'https://meet.google.com/jqv-rxqe-urw?hl=en';

/** The part of a Playwright page the selector waits touch; `visible` lists the selectors that show. */
function fakePage(visible: string[]) {
  const el = { __element: true };
  const page = {
    polls: 0,
    url: () => MEETING,
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => visible.includes(sel),
        elementHandle: async () => (visible.includes(sel) ? el : null),
      }),
    }),
    waitForTimeout: async (_ms: number) => { page.polls++; await new Promise((r) => setTimeout(r, 1)); },
    screenshot: async (_o: any) => {},
    evaluate: async (_fn: any) => ({ lang: 'en', nav: 'en-US' }),
    evaluateHandle: async (_fn: any, _opts: any) => ({
      getProperty: async (_k: string) => ({ jsonValue: async () => [], asElement: () => null }),
      dispose: async () => {},
    }),
  };
  return page;
}

/** Run a wait and report how it ended and how long it took. */
async function outcomeOf(wait: () => Promise<{ selector: string }>): Promise<{ ended: string; ms: number }> {
  const started = Date.now();
  try {
    const { selector } = await wait();
    return { ended: `found ${selector}`, ms: Date.now() - started };
  } catch (e: any) {
    return { ended: e instanceof MeetTurnedAwayError ? 'turned away' : String(e?.message || e).slice(0, 16), ms: Date.now() - started };
  }
}

async function main() {
  console.log('isOffTheMeeting');
  check('the product page is off the meeting',
    isOffTheMeeting('https://workspace.google.com/products/meet/?hl=en', MEETING, 'OK, got it'), true);
  check('Meet\'s own refusal on the meeting\'s URL is off the meeting',
    isOffTheMeeting(MEETING, MEETING, "You can't join this video call\nReturning to home screen"), true);
  check('Meet\'s home screen is off the meeting',
    isOffTheMeeting('https://meet.google.com/landing?hl=en', MEETING, ''), true);
  check('the meeting\'s green room is on the meeting',
    isOffTheMeeting(MEETING, MEETING, 'What\'s your name?\nAsk to join'), false);
  check('Meet moving a guest to /meet/<code> is still the meeting (live, 2026-11-10)',
    isOffTheMeeting('https://meet.google.com/meet/jqv-rxqe-urw?hl=en', MEETING, 'Ask to join'), false);
  check('another meeting\'s code is off the meeting',
    isOffTheMeeting('https://meet.google.com/abc-defg-hij?hl=en', MEETING, ''), true);
  check('a URL that cannot be read is not judged off',
    isOffTheMeeting('not a url', MEETING, ''), false);

  console.log('withMeetLinkRetry');
  {
    const reopened: string[] = [];
    let tries = 0;
    const result = await withMeetLinkRetry(async () => {
      tries++;
      if (tries < 3) throw new Error('Could not locate join button');
      return 'joined';
    }, { offTheMeeting: async () => true, reopen: async () => { reopened.push('reopen'); }, log: () => {} });
    check('turned away twice, the third open of the link gets in', [result, tries, reopened.length], ['joined', 3, 2]);
  }
  {
    let tries = 0;
    let message = '';
    try {
      await withMeetLinkRetry(async () => { tries++; throw new Error('Could not locate join button'); },
        { offTheMeeting: async () => true, reopen: async () => {}, log: () => {} });
    } catch (e: any) { message = String(e?.message || e); }
    check('after the retries it fails with the join error, as before',
      [tries, message], [MEET_REDIRECT_RETRIES + 1, 'Could not locate join button']);
    // Half of the loads were refused in a cluster pod (8 of 20, 2026-12-07); ten tries leave about
    // one join in a thousand refused throughout.
    check('the link is opened ten times before giving up', MEET_REDIRECT_RETRIES + 1, 10);
  }
  {
    let tries = 0;
    let message = '';
    try {
      await withMeetLinkRetry(async () => { tries++; throw new Error('Could not locate join button'); },
        { offTheMeeting: async () => false, reopen: async () => {}, log: () => {} });
    } catch (e: any) { message = String(e?.message || e); }
    check('a failure on the meeting itself is not retried', [tries, message], [1, 'Could not locate join button']);
  }

  {
    let tries = 0;
    let message = '';
    try {
      await withMeetLinkRetry(async () => { tries++; throw new Error('Browser profile signed out'); },
        { offTheMeeting: async () => { throw new Error('page closed'); }, reopen: async () => {}, log: () => {} });
    } catch (e: any) { message = String(e?.message || e); }
    check('a page that cannot be read leaves the join failing with its own error', [tries, message], [1, 'Browser profile signed out']);
  }

  console.log('a signed-in bot sent to Google\'s sign-in page');
  check('Google\'s sign-in page is recognised by its host',
    isGoogleSignInPage('https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmeet.google.com%2Fjqv-rxqe-urw'), true);
  check('the product page is not the sign-in page', isGoogleSignInPage('https://workspace.google.com/products/meet/'), false);
  check('the meeting is not the sign-in page', isGoogleSignInPage(MEETING), false);
  check('a URL that cannot be read is not the sign-in page', isGoogleSignInPage('not a url'), false);
  {
    // Opening the link again cannot sign the bot in: the session has to be exported again.
    let tries = 0;
    const reopened: string[] = [];
    let caught: any = null;
    try {
      await withMeetLinkRetry(async () => { tries++; throw new MeetTurnedAwayError('the signed-in lobby', 'https://accounts.google.com/v3/signin'); },
        { offTheMeeting: async () => true, signedOut: async () => true, reopen: async () => { reopened.push('reopen'); }, log: () => {} });
    } catch (e) { caught = e; }
    check('the join fails as signed out, and the link is not opened again',
      [caught instanceof AuthSessionError, caught?.outcome, tries, reopened.length], [true, 'auth_session_missing', 1, 0]);
  }
  {
    let tries = 0;
    const result = await withMeetLinkRetry(async () => {
      tries++;
      if (tries < 2) throw new MeetTurnedAwayError('the signed-in lobby', 'https://workspace.google.com/products/meet/');
      return 'joined';
    }, { offTheMeeting: async () => true, signedOut: async () => false, reopen: async () => {}, log: () => {} });
    check('a signed-in bot sent to any other page is still retried', [result, tries], ['joined', 2]);
  }
  {
    let tries = 0;
    let message = '';
    try {
      await withMeetLinkRetry(async () => { tries++; throw new Error('Could not locate join button'); },
        { offTheMeeting: async () => false, signedOut: async () => { throw new Error('page closed'); }, reopen: async () => {}, log: () => {} });
    } catch (e: any) { message = String(e?.message || e); }
    check('a sign-in check that fails leaves the join failing with its own error', [tries, message], [1, 'Could not locate join button']);
  }

  console.log('a wait ends as soon as Google has turned the bot away');
  {
    const page = fakePage([]);
    const { ended, ms } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 120000, 'name input', async () => true));
    check('the name input wait stops at once instead of running out its two minutes', [ended, ms < 2000], ['turned away', true]);
  }
  {
    const page = fakePage([]);
    const { ended, ms } = await outcomeOf(() => waitForLobbyCta(page as any, ['#join'], 60000, 'join button', async () => true));
    check('the join button wait stops at once too', [ended, ms < 2000], ['turned away', true]);
  }
  {
    const page = fakePage([]);
    const { ended } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 120000, 'name input', async () => page.polls >= 3));
    check('a refusal that shows a few polls in ends the wait then', [ended, page.polls], ['turned away', 3]);
  }
  {
    // Meet's home screen has a text field and buttons of its own.
    const page = fakePage(['#name']);
    const { ended } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 120000, 'name input', async () => true));
    check('a matching element on the page the bot was sent to is not taken for the lobby', ended, 'turned away');
  }
  {
    const page = fakePage(['#name']);
    const { ended } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 120000, 'name input', async () => false));
    check('on the meeting the element is found as before', ended, 'found #name');
  }
  {
    const page = fakePage([]);
    const { ended } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 20, 'name input'));
    check('a wait given no refusal check still runs out its time', ended, 'Could not locate');
  }
  {
    const page = fakePage([]);
    const { ended } = await outcomeOf(() => waitForAnySelector(page as any, ['#name'], 20, 'name input', async () => { throw new Error('page closed'); }));
    check('a refusal check that fails does not end the wait', ended, 'Could not locate');
  }
  {
    // Attend dev-rukhun, 2026-12-17, Vexa meeting 36: a signed-in bot was sent to the Meet product
    // page, where the broad last-resort selector for the join button matched a button of that
    // page. The bot clicked it and then waited fifteen minutes to be admitted to a marketing page.
    const BROAD = googleAuthJoinCtaSelectors[googleAuthJoinCtaSelectors.length - 1];
    const page = fakePage([BROAD]);
    const { ended, ms } = await outcomeOf(() =>
      waitForLobbyCta(page as any, googleAuthJoinCtaSelectors, 30000, 'authenticated join CTA', async () => true));
    check('a signed-in bot sent away from the meeting clicks nothing there', [ended, ms < 2000], ['turned away', true]);
  }
  {
    const BROAD = googleAuthJoinCtaSelectors[googleAuthJoinCtaSelectors.length - 1];
    const page = fakePage([BROAD]);
    const { ended } = await outcomeOf(() =>
      waitForLobbyCta(page as any, googleAuthJoinCtaSelectors, 30000, 'authenticated join CTA', async () => false));
    check('in the signed-in lobby the same selector still finds the join button', ended, `found ${BROAD}`);
  }
  {
    let tries = 0;
    const result = await withMeetLinkRetry(async () => {
      tries++;
      if (tries < 2) throw new MeetTurnedAwayError('name input', MEETING);
      return 'joined';
    }, { offTheMeeting: async () => true, reopen: async () => {}, log: () => {} });
    check('a wait ended early is retried like one that ran out', [result, tries], ['joined', 2]);
  }

  // A saved Google session ends on Google's side, with no date in the file. Failing the join on it
  // cost every Meet meeting until somebody renewed the session; a guest join still records them.
  console.log('\n=== a session Google no longer accepts ===');
  {
    const steps: string[] = [];
    const reasons: string[] = [];
    await joinSignedInOrAsGuest({
      signedIn: async () => { steps.push('signed-in'); throw new AuthSessionError('Google sent the signed-in bot to its sign-in page'); },
      asGuest: async () => { steps.push('guest'); },
      forgetSession: async () => { steps.push('forget'); },
      guestFallback: true,
      onSessionEnded: (reason) => reasons.push(reason),
    });
    check('the bot drops the session and joins as a guest', steps, ['signed-in', 'forget', 'guest']);
    check('...and says the session ended, with why', reasons, ['Google sent the signed-in bot to its sign-in page']);
  }
  {
    const steps: string[] = [];
    let caught: any;
    try {
      await joinSignedInOrAsGuest({
        signedIn: async () => { throw new AuthSessionError('signed out'); },
        asGuest: async () => { steps.push('guest'); },
        forgetSession: async () => { steps.push('forget'); },
        guestFallback: false,
        onSessionEnded: () => { steps.push('told'); },
      });
    } catch (e) { caught = e; }
    check('without the fallback a signed-out bot still fails the join, as a restored profile does',
      [caught instanceof AuthSessionError, steps], [true, []]);
  }
  {
    const steps: string[] = [];
    let caught: any;
    try {
      await joinSignedInOrAsGuest({
        signedIn: async () => { throw new MeetTurnedAwayError('the signed-in lobby', 'https://workspace.google.com/products/meet/'); },
        asGuest: async () => { steps.push('guest'); },
        forgetSession: async () => { steps.push('forget'); },
        guestFallback: true,
        onSessionEnded: () => { steps.push('told'); },
      });
    } catch (e) { caught = e; }
    check('any other failure of the signed-in join stands: the session is not blamed for it',
      [caught instanceof MeetTurnedAwayError, steps], [true, []]);
  }
  {
    const steps: string[] = [];
    await joinSignedInOrAsGuest({
      signedIn: async () => { steps.push('signed-in'); },
      asGuest: async () => { steps.push('guest'); },
      forgetSession: async () => { steps.push('forget'); },
      guestFallback: true,
      onSessionEnded: () => { steps.push('told'); },
    });
    check('a session that works is used and nothing else happens', steps, ['signed-in']);
  }
  {
    let caught: any;
    try {
      await joinSignedInOrAsGuest({
        signedIn: async () => { throw new AuthSessionError('signed out'); },
        asGuest: async () => { throw new MeetTurnedAwayError('the guest lobby', 'https://workspace.google.com/products/meet/'); },
        forgetSession: async () => {},
        guestFallback: true,
        onSessionEnded: () => {},
      });
    } catch (e) { caught = e; }
    check('a guest join that fails too fails as itself, to be retried like any guest join', caught instanceof MeetTurnedAwayError, true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main();
