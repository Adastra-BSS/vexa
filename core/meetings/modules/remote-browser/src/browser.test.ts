/**
 * browser.test — the saved-session launch, driven with a stub launcher (no real browser).
 *
 * What must hold: the browser is started without a profile folder, the session's cookies are in
 * the context from its creation, and closing the session closes the whole browser, since a
 * context made this way does not own the process the way a persistent one does.
 *
 * Same shape as auth.smoke.test.ts (tsx + exit code, no assert lib).
 */
import { launchSessionBrowser } from './browser';
import type { BrowserLauncher } from './browser';

const fails: string[] = [];
const check = (cond: boolean, msg: string) => { if (!cond) fails.push(msg); };

const calls: string[] = [];
let launchOptions: any = null;
let contextOptions: any = null;

const page = { id: 'page' };
const context = {
  newPage: async () => { calls.push('newPage'); return page; },
  close: async () => { calls.push('context.close'); },
};
const browser = {
  newContext: async (options: unknown) => { calls.push('newContext'); contextOptions = options; return context; },
  close: async () => { calls.push('browser.close'); },
};
const launcher = {
  launch: async (options: unknown) => { calls.push('launch'); launchOptions = options; return browser; },
  launchPersistentContext: async () => { calls.push('launchPersistentContext'); return context; },
} as unknown as BrowserLauncher;

const cookies = [{ name: 'SID', value: 'v', domain: '.google.com', path: '/' }];

(async () => {
  const session = await launchSessionBrowser({ args: ['--no-sandbox'], cookies, locale: 'en-US' }, launcher);

  check(!calls.includes('launchPersistentContext'), 'a saved session must not start the browser on a profile folder');
  check(calls.join(',') === 'launch,newContext,newPage', `launch order was ${calls.join(',')}`);
  check(launchOptions.headless === false, 'the browser is headed by default, like every other bot');
  check(JSON.stringify(launchOptions.args) === JSON.stringify(['--no-sandbox']), 'the launch flags are passed through');
  check(
    JSON.stringify(launchOptions.ignoreDefaultArgs) === JSON.stringify(['--enable-automation']),
    'the launch drops the same default flag as the persistent launch',
  );
  check(contextOptions.viewport === null, 'the page takes the window size, as in the persistent launch');
  check(contextOptions.locale === 'en-US', 'the locale is set on the context');
  const loaded = contextOptions.storageState?.cookies ?? [];
  check(
    loaded.length === 1 && loaded[0].name === 'SID' && loaded[0].value === 'v' && loaded[0].domain === '.google.com',
    'the cookies are in the context from its creation',
  );
  check(
    loaded[0]?.expires === -1 && loaded[0]?.sameSite === 'Lax' && loaded[0]?.secure === false && loaded[0]?.httpOnly === false,
    'a cookie saved without optional fields gets the session-cookie defaults a storage state requires',
  );
  check((session.page as unknown) === page && (session.context as unknown) === context, 'the context and its page are returned');

  await session.close();
  check(calls.includes('browser.close'), 'closing the session closes the browser, not only its context');

  if (fails.length) {
    console.error(`browser.test FAILED (${fails.length}):\n  - ${fails.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('browser.test OK');
})();
