/**
 * browser — the one true persistent-context launch.
 *
 * A *persistent* context (vs a fresh newContext) is what makes authentication work:
 * cookies / localStorage / Login Data written into `dataDir` survive across launches.
 * Carved from the two byte-identical call sites in vexa-bot (browser-session.ts and
 * the index.ts authenticated branch) — same options, single source of truth.
 */
import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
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

export interface ConnectOverCdpOptions {
  /** The DevTools HTTP endpoint of a Chromium someone else started, e.g. http://127.0.0.1:9222. */
  endpoint: string;
  /** How long to keep retrying while the endpoint is not up yet. */
  timeoutMs: number;
  /** Pause between attempts. */
  retryMs?: number;
}

/**
 * Attach to a Chromium this process did not launch (an app's embedded WebView2, say), retrying
 * until its DevTools endpoint answers. The returned context is the browser's default one, holding
 * the app's own pages. Closing the handle detaches; it does not end the browser.
 */
export async function connectOverCdp(
  opts: ConnectOverCdpOptions,
): Promise<{ context: BrowserContext; detach(): Promise<void> }> {
  const deadline = Date.now() + opts.timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const browser = await chromium.connectOverCDP(opts.endpoint, { timeout: 10_000 });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => { /* detach only */ });
        throw new Error('the browser exposes no context yet');
      }
      return { context: context as BrowserContext, detach: () => browser.close() };
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, opts.retryMs ?? 2_000));
    }
  }
  throw new Error(`no DevTools endpoint at ${opts.endpoint} within ${opts.timeoutMs} ms: ${String(last)}`);
}
