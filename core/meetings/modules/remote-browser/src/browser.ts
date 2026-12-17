/**
 * browser — the one true persistent-context launch.
 *
 * A *persistent* context (vs a fresh newContext) is what makes authentication work:
 * cookies / localStorage / Login Data written into `dataDir` survive across launches.
 * Carved from the two byte-identical call sites in vexa-bot (browser-session.ts and
 * the index.ts authenticated branch) — same options, single source of truth.
 */
import { chromium } from 'playwright-extra';
import type { BrowserContext, BrowserType, Page } from 'playwright';
import { BROWSER_DATA_DIR } from './session-store';

export interface LaunchPersistentOptions {
  /** Chromium profile dir — the durable session lives here. Defaults to BROWSER_DATA_DIR. */
  dataDir?: string;
  /** Launch flags — getBrowserSessionArgs() (VNC) or getAuthenticatedBrowserArgs() (bot). */
  args: string[];
  /** Headed by default (Xvfb under VNC); pass true only for headless contexts. */
  headless?: boolean;
  /** Pinned UI locale (#856) — sets navigator.language / Accept-Language on the
   *  context. Defaults to BOT_UI_LOCALE (env), else en-US. Keeps the page-level
   *  locale byte-identical to the --lang launch flag the caller passes in args. */
  locale?: string;
}

export async function launchPersistentBrowser(
  opts: LaunchPersistentOptions,
): Promise<{ context: BrowserContext; page: Page }> {
  const dataDir = opts.dataDir ?? BROWSER_DATA_DIR;
  const locale = opts.locale ?? ((process.env.BOT_UI_LOCALE || '').trim() || 'en-US');
  const context = await chromium.launchPersistentContext(dataDir, {
    headless: opts.headless ?? false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: opts.args,
    viewport: null,
    locale,
  });
  const pages = context.pages();
  const page = pages.length > 0 ? pages[0] : await context.newPage();
  return { context: context as BrowserContext, page: page as Page };
}

/** What launches the browser: playwright-extra's chromium, or a stub in tests. */
export type BrowserLauncher = Pick<BrowserType, 'launch'>;

/** A cookie as Playwright's storage state holds it. */
export interface SessionBrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface LaunchSessionOptions {
  /** Launch flags, the same set a persistent launch takes. */
  args: string[];
  /** The saved session's cookies, present in the context from its creation. */
  cookies: SessionBrowserCookie[];
  /** Headed by default, as in the persistent launch. */
  headless?: boolean;
  /** Pinned UI locale; defaults to BOT_UI_LOCALE (env), else en-US. */
  locale?: string;
}

/**
 * Launch a browser that carries a saved sign-in (exported cookies) without a profile folder.
 *
 * A saved Google session does not survive a browser started on a profile folder: measured on
 * 2026-12-17 with stock Chromium 151 and 159, the full build on an empty profile with the cookies
 * added had the session cancelled at Google within two minutes, before any Meet page was opened,
 * and the exported file was then refused everywhere. The same build, flags and cookies in a
 * context with no profile behind it stayed signed in across repeated launches. So a session that
 * arrives as cookies gets a plain launch and a fresh context holding them.
 *
 * The caller must use the returned close(): this context does not own the browser process the
 * way a persistent context does, so closing only the context would leave the browser running.
 */
export async function launchSessionBrowser(
  opts: LaunchSessionOptions,
  launcher: BrowserLauncher = chromium as unknown as BrowserLauncher,
): Promise<{ context: BrowserContext; page: Page; close(): Promise<void> }> {
  const locale = opts.locale ?? ((process.env.BOT_UI_LOCALE || '').trim() || 'en-US');
  const browser = await launcher.launch({
    headless: opts.headless ?? false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: opts.args,
  });
  const context = await browser.newContext({
    viewport: null,
    locale,
    storageState: { cookies: opts.cookies.map((c) => ({ expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const, ...c })), origins: [] },
  });
  const page = await context.newPage();
  return {
    context,
    page,
    async close() {
      await browser.close();
    },
  };
}
