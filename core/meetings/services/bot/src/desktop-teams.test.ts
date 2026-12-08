/**
 * The desktop client switch and the deep link it opens meetings by. The launch itself needs Wine,
 * the pinned Teams build and a display, so it is proven on a real bot, not here.
 *
 * Run: npx tsx src/desktop-teams.test.ts
 */

import { desktopLayoutFrom, teamsDeepLink, usesDesktopTeams } from './desktop-teams';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}
function throws(name: string, fn: () => unknown) {
  try { fn(); check(name, 'returned', 'threw'); } catch { check(name, 'threw', 'threw'); }
}

const join = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_X%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%7d';
check('a meetup-join link keeps its path and query on the msteams scheme',
  teamsDeepLink(join), 'msteams:/l/meetup-join/19%3ameeting_X%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%7d');
check('a short meet link keeps its passcode', teamsDeepLink('https://teams.microsoft.com/meet/123?p=abc'), 'msteams:/meet/123?p=abc');
throws('a teams.live.com link has no desktop deep link', () => teamsDeepLink('https://teams.live.com/meet/123'));

check('BOT_TEAMS_CLIENT=desktop puts a Teams bot on the desktop client', usesDesktopTeams({ platform: 'teams' }, { BOT_TEAMS_CLIENT: 'desktop' }), true);
check('the switch is case- and space-tolerant', usesDesktopTeams({ platform: 'teams' }, { BOT_TEAMS_CLIENT: ' Desktop ' }), true);
check('unset keeps Teams in the browser', usesDesktopTeams({ platform: 'teams' }, {}), false);
check('other platforms never take the desktop client', usesDesktopTeams({ platform: 'google_meet' }, { BOT_TEAMS_CLIENT: 'desktop' }), false);

check('the meeting window is fitted to the recorded display', desktopLayoutFrom({ VIDEO_RESOLUTION: '1280x720' }).display.width, 1280);
check('the image sets where Teams lives', desktopLayoutFrom({ TEAMS_DIR: '/x/teams' }).teamsDir, '/x/teams');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
