/**
 * What the bot's page says while it waits to be admitted (Attend dev-rukhun, 2026-12-07, Vexa
 * meeting 22): Meet's page reported `DisconnectedError, EndCause = 72` 0.9 s after the bot asked
 * to join, the host never saw a knock, and the bot logged nothing for the 7.5 minutes it waited.
 * The waiting loops now say at set moments which of Meet's known texts the page shows, so a knock
 * that Google dropped can be told from one the host has not answered. The page's text itself is
 * never logged: a lobby names the account the bot joins as and the people already in the call.
 *
 * Run: npx tsx src/googlemeet/waiting-page.test.ts
 */

import { describeLobbyPage, describeWaitingPage, pageMarks, waitingPageLogDue } from './waiting-page';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

const URL = 'https://meet.google.com/jqv-rxqe-urw?hl=en';
const WAITING = 'Asking to be let in...\n\n  You\'ll join the call when someone lets you in\nReturn to home screen';
const SIGNED_IN_LOBBY = 'Ready to join?\nAlice Novak and 3 others are in this call\nJoining as\nnotetaker@example.com\nJoin now';

console.log('pageMarks');
check('the known texts on the page are named, in a fixed order',
  pageMarks(WAITING), ['Asking to be let in', "You'll join the call when someone lets you in", 'Return to home screen']);
check('a page with none of them names nothing', pageMarks('Something Meet has never shown before'), []);
check('Google\'s refusal is one of them', pageMarks("You can't join this video call\nReturning to home screen"),
  ["You can't join this video call", 'Returning to home screen']);

console.log('describeWaitingPage');
check('the line carries the URL, the known texts and the size of the page, on one line',
  describeWaitingPage(URL, WAITING, 12000),
  `[waiting-page] 12s url=${URL} marks="Asking to be let in | You'll join the call when someone lets you in | Return to home screen" chars=${WAITING.trim().length} account=no`);
check('an empty page is said to be empty, not left out',
  describeWaitingPage(URL, '  \n ', 10000), `[waiting-page] 10s url=${URL} marks="(none)" chars=0 account=no`);
check('a page with text the bot does not know still shows that it held something',
  describeWaitingPage(URL, 'Something Meet has never shown before', 10000),
  `[waiting-page] 10s url=${URL} marks="(none)" chars=37 account=no`);

// Attend dev-rukhun, 2026-12-08, Vexa meeting 8bab070c: the page stayed on the meeting link for two
// minutes with neither the name field nor Google's refusal text, and the log did not say what it showed.
console.log('describeLobbyPage');
check('the line names the element the bot is waiting for',
  describeLobbyPage('name input', URL, 'Getting ready...\nYou\'ll be able to join in just a moment', 10000),
  `[lobby-page] 10s waiting for name input url=${URL} marks="Getting ready | You'll be able to join in just a moment" chars=56 account=no`);
check('an empty lobby page is said to be empty',
  describeLobbyPage('join button', URL, '', 120000), `[lobby-page] 120s waiting for join button url=${URL} marks="(none)" chars=0 account=no`);
{
  const line = describeLobbyPage('the join click', URL, SIGNED_IN_LOBBY, 0);
  check('a signed-in lobby says that an account is shown, and which known texts',
    line.slice(line.indexOf('marks=')),
    `marks="Ready to join? | Join now | Joining as" chars=${SIGNED_IN_LOBBY.length} account=shown`);
  check('the account\'s address is not in the line', line.includes('notetaker@example.com'), false);
  check('nor is anyone the lobby names', line.includes('Alice'), false);
}

console.log('waitingPageLogDue');
check('nothing is written in the first seconds, while the knock is still being sent', waitingPageLogDue(4000, null), false);
check('the first line is written ten seconds in', waitingPageLogDue(10000, null), true);
check('not again a few seconds later', waitingPageLogDue(16000, 10000), false);
check('again a minute after the last one', waitingPageLogDue(70000, 10000), true);
check('and each minute after that', [waitingPageLogDue(129000, 70000), waitingPageLogDue(130000, 70000)], [false, true]);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
