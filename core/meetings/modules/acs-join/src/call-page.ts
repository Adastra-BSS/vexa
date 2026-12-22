/** The call page seen from Node: opened once, then commanded, with its events delivered in order. */
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import { COMMANDS_OBJECT, EVENT_BINDING, type PageCommands, type PageEvent } from './protocol.js';

/** WebRTC needs a secure context, so the page gets an https origin that never leaves the browser. */
const ORIGIN = 'https://acs-call.test';
const HTML = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Call</title></head><body><script src="/page.js"></script></body></html>';
const BUNDLE = new URL('./page.bundle.js', import.meta.url);

export interface CallPage {
  run<C extends keyof PageCommands>(command: C, args: Parameters<PageCommands[C]>[0]): ReturnType<PageCommands[C]>;
}

export async function openCallPage(page: Page, onEvent: (event: PageEvent) => void): Promise<CallPage> {
  await page.exposeFunction(EVENT_BINDING, onEvent);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') await route.fulfill({ contentType: 'text/html', body: HTML });
    else if (path === '/page.js') await route.fulfill({ contentType: 'text/javascript', body: await readFile(BUNDLE) });
    else await route.fulfill({ status: 404, body: '' });
  });
  await page.goto(`${ORIGIN}/`);
  return {
    run: ((command: string, args: object) => page.evaluate(
      ({ object, command, args }) => (window as unknown as Record<string, Record<string, (a: object) => unknown>>)[object][command](args),
      { object: COMMANDS_OBJECT, command, args },
    )) as CallPage['run'],
  };
}
