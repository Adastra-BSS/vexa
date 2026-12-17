/**
 * A saved Google session for the bot (BOT_GOOGLE_SESSION): a Meet bot that has one joins signed in
 * to that account instead of as an anonymous guest.
 *
 * Attend dev-rukhun, 2026-12-07/08: Google refused the anonymous bot at the door in three ways
 * (the page load, a lobby that asked "Continue as guest", and the knock itself), while the
 * signed-in host in the same meeting got in every time.
 * Run: npx tsx src/google-session.test.ts
 */
import {
  GOOGLE_SESSION_ENV,
  GoogleSessionError,
  joinsSignedInToGoogle,
  signedInMeetLaunch,
  loadGoogleSession,
} from './google-session.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

const cookie = (name: string, domain = '.google.com') => ({
  name, value: `value-of-${name}`, domain, path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'None',
});
const encode = (state: unknown): string => Buffer.from(JSON.stringify(state)).toString('base64');
const SIGNED_IN = encode({ cookies: [cookie('SID'), cookie('__Secure-1PSID'), cookie('NID')], origins: [] });
const env = (value?: string): NodeJS.ProcessEnv => (value === undefined ? {} : { [GOOGLE_SESSION_ENV]: value });

/** The error a load fails with, or null when it does not fail. */
function failureOf(value: string): GoogleSessionError | null {
  try { loadGoogleSession('google_meet', env(value)); return null; }
  catch (e) { if (e instanceof GoogleSessionError) return e; throw e; }
}

console.log('loadGoogleSession');
check('no session configured: the bot joins as a guest, as before', loadGoogleSession('google_meet', env()) === null);
check('an empty value is no session', loadGoogleSession('google_meet', env('  ')) === null);
{
  const session = loadGoogleSession('google_meet', env(SIGNED_IN));
  check('a saved session gives its cookies to the browser',
    JSON.stringify(session?.cookies.map((c) => c.name)) === JSON.stringify(['SID', '__Secure-1PSID', 'NID']),
    JSON.stringify(session?.cookies.map((c) => c.name)));
  check('a cookie keeps what the browser needs to send it',
    JSON.stringify(session?.cookies[0]) === JSON.stringify(cookie('SID')), JSON.stringify(session?.cookies[0]));
}
check('a Teams bot gets no Google session', loadGoogleSession('teams', env(SIGNED_IN)) === null);
check('nor does a Zoom bot', loadGoogleSession('zoom', env(SIGNED_IN)) === null);

console.log('a session that cannot sign the bot in fails the launch');
{
  const failure = failureOf('this is not a session');
  check('a value that is not a saved session is refused', failure !== null);
  check('the error names the setting and its size, never its contents',
    !!failure && failure.message.includes(GOOGLE_SESSION_ENV) && failure.message.includes('21 characters')
      && !failure.message.includes('this is not'), failure?.message);
}
check('a session with no cookie list is refused', failureOf(encode({ origins: [] })) !== null);
{
  const failure = failureOf(encode({ cookies: [cookie('NID'), cookie('SID', '.example.com')], origins: [] }));
  check('a session without a Google sign-in cookie is refused: the account was not signed in when it was saved',
    !!failure && failure.message.includes('SID'), failure?.message);
  check('no cookie value reaches the error', !!failure && !failure.message.includes('value-of-'), failure?.message);
}

console.log('joinsSignedInToGoogle');
check('a Meet bot with a session takes the signed-in lobby', joinsSignedInToGoogle('google_meet', env(SIGNED_IN)));
check('a Meet bot without one takes the guest lobby', !joinsSignedInToGoogle('google_meet', env()));
check('a Teams bot never does', !joinsSignedInToGoogle('teams', env(SIGNED_IN)));

console.log('signedInMeetLaunch');
{
  const launch = signedInMeetLaunch('google_meet', env(SIGNED_IN));
  check('a signed-in Meet bot launches headless: Google kept the session for that browser and cancelled it for the headed one',
    launch?.headless === true);
  check('on the full Chromium build, not the separate headless shell the image does not carry', launch?.channel === 'chromium');
  check('with input through the page: a headless browser has no window for OS-level input to land on',
    launch?.uiInteractionMode === 'synthetic');
}
check('a Meet bot without a session launches as it always did', signedInMeetLaunch('google_meet', env()) === null);
check('so does a Teams bot, session or not', signedInMeetLaunch('teams', env(SIGNED_IN)) === null);

console.log(`\n${failed === 0 ? 'all passed' : `${failed} failed`}`);
if (failed) process.exit(1);
