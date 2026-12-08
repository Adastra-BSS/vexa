/**
 * What the bot's page says while it waits to be admitted (Attend dev-rukhun, 2026-12-07, Vexa
 * meeting 22): Meet's page reported `DisconnectedError, EndCause = 72` 0.9 s after the bot asked
 * to join, the host never saw a knock, and the bot logged nothing for the 7.5 minutes it waited.
 * The waiting loops now write the page's visible text to the log at set moments, so a knock that
 * Google dropped can be told from one the host has not answered.
 *
 * Run: npx tsx src/googlemeet/waiting-page.test.ts
 */

import { WAITING_PAGE_TEXT_LIMIT, describeLobbyPage, describeWaitingPage, waitingPageLogDue } from './waiting-page';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

const URL = 'https://meet.google.com/jqv-rxqe-urw?hl=en';

console.log('describeWaitingPage');
check('the page text is written on one line, with its URL',
  describeWaitingPage(URL, 'Asking to be let in...\n\n  You\'ll join the call when someone lets you in\nReturn to home screen', 12000),
  `[waiting-page] 12s url=${URL} text="Asking to be let in... | You'll join the call when someone lets you in | Return to home screen"`);
check('an empty page is said to be empty, not left out',
  describeWaitingPage(URL, '  \n ', 10000), `[waiting-page] 10s url=${URL} text="(none)"`);
{
  const line = describeWaitingPage(URL, 'x'.repeat(WAITING_PAGE_TEXT_LIMIT + 500), 10000);
  const text = line.slice(line.indexOf('text="') + 6, -1);
  check('a long page is cut to the limit and marked as cut', [text.length, text.endsWith('...')], [WAITING_PAGE_TEXT_LIMIT + 3, true]);
}
check('a quote in the page text cannot end the line early',
  describeWaitingPage(URL, 'He said "hello"', 10000), `[waiting-page] 10s url=${URL} text="He said 'hello'"`);

// Attend dev-rukhun, 2026-12-08, Vexa meeting 8bab070c: the page stayed on the meeting link for two
// minutes with neither the name field nor Google's refusal text, and the log did not say what it showed.
console.log('describeLobbyPage');
check('the line names the element the bot is waiting for',
  describeLobbyPage('name input', URL, 'Getting ready...\nYou\'ll be able to join in just a moment', 10000),
  `[lobby-page] 10s waiting for name input url=${URL} text="Getting ready... | You'll be able to join in just a moment"`);
check('an empty lobby page is said to be empty',
  describeLobbyPage('join button', URL, '', 120000), `[lobby-page] 120s waiting for join button url=${URL} text="(none)"`);
{
  const line = describeLobbyPage('name input', URL, 'x'.repeat(WAITING_PAGE_TEXT_LIMIT + 500), 10000);
  check('a long lobby page is cut the same way', line.endsWith('..."'), true);
}

console.log('waitingPageLogDue');
check('nothing is written in the first seconds, while the knock is still being sent', waitingPageLogDue(4000, null), false);
check('the first line is written ten seconds in', waitingPageLogDue(10000, null), true);
check('not again a few seconds later', waitingPageLogDue(16000, 10000), false);
check('again a minute after the last one', waitingPageLogDue(70000, 10000), true);
check('and each minute after that', [waitingPageLogDue(129000, 70000), waitingPageLogDue(130000, 70000)], [false, true]);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
