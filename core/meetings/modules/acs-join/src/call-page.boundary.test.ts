/**
 * The real call page in a real headless chromium, without a call: it loads, answers a bad token with a
 * value instead of an exception, and records a mix nobody is in. Skips, loudly, where no chromium starts.
 * Needs the built page (pnpm run build). Run: npx tsx src/call-page.boundary.test.ts
 */
import { existsSync } from 'node:fs';
import { launchCallBrowser } from './browser.js';
import type { PageEvent } from './protocol.js';
import { check, finish } from './test-page.js';

// The page is built into dist/, so it is the built module that finds it.
const built = new URL('../dist/call-page.js', import.meta.url);
if (!existsSync(new URL('../dist/page.bundle.js', import.meta.url))) throw new Error('build the package first: pnpm run build');
const { openCallPage } = await import(built.href) as typeof import('./call-page.js');

const browser = await launchCallBrowser({ executablePath: process.env.BOT_ACS_CHROMIUM_PATH }).catch((e: Error) => {
  console.log(`SKIPPED: no chromium starts here (${e.message.split('\n')[0]})`);
  process.exit(0);
});
const events: PageEvent[] = [];
const page = await openCallPage(browser.page, (event) => { events.push(event); });

const joined = await page.run('join', { token: 'not-a-token', meetingLink: 'https://teams.microsoft.com/l/meetup-join/x', displayName: 'Notetaker' });
check('a token the SDK cannot read is a failure with its words', !joined.ok && joined.message.length > 0, joined);

const picture = await page.run('showPicture', { png: '' });
check('a picture before a call is a failure', !picture.ok && picture.message.includes('no call'), picture);

const chat = await page.run('recentChat', { endpoint: 'https://acs.example' });
check('chat before a call is a failure', !chat.ok && chat.message.includes('no chat thread'), chat);

const capture = await page.run('startCapture', { timesliceMs: 500 });
check('capture starts with nobody in the call', capture.ok, capture);
await new Promise((resolve) => { setTimeout(resolve, 2_200); });
await page.run('stopCapture', {});
const chunks = events.filter((e) => e.type === 'chunk');
check('the recording runs through silence and ends with its final part', chunks.length >= 4 && chunks.at(-1)?.isFinal === true
  && chunks.slice(0, -1).every((c) => !c.isFinal) && chunks.map((c) => c.seq).join() === chunks.map((_, i) => i).join(), chunks.map((c) => [c.seq, c.isFinal, c.base64.length]));
check('the parts are one webm file', Buffer.from(chunks[0]?.base64 ?? '', 'base64').subarray(0, 4).toString('hex') === '1a45dfa3');
check('the recording origin came first', events.findIndex((e) => e.type === 'recording-started') !== -1
  && events.findIndex((e) => e.type === 'recording-started') < events.findIndex((e) => e.type === 'chunk'), events.map((e) => e.type));
check('silence is reported as silence', events.some((e) => e.type === 'level') && events.every((e) => e.type !== 'level' || e.peak === 0));
await browser.close();
finish('acs call page');
