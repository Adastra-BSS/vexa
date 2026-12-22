import { chromium, type Page } from 'playwright';

export interface CallBrowser { page: Page; close(): Promise<void> }

/** A headless chromium for the call page: no display and no sound server. The microphone is the
 *  browser's fake one, granted without a prompt; the bot stays muted for the whole call. */
export async function launchCallBrowser(options: { executablePath?: string } = {}): Promise<CallBrowser> {
  const browser = await chromium.launch({
    headless: true,
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const page = await browser.newPage();
  return { page, close: () => browser.close() };
}
