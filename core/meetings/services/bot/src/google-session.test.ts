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
  fallsBackToGuest,
  joinsSignedInToGoogle,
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
// The sign-in cookie has to be Google's own: a domain that only ends in the same letters is not.
check('a sign-in cookie of a domain that merely ends in google.com is refused',
  failureOf(encode({ cookies: [cookie('SID', 'notgoogle.com')], origins: [] })) !== null);
check('a sign-in cookie on google.com itself is accepted',
  loadGoogleSession('google_meet', env(encode({ cookies: [cookie('SID', 'google.com')], origins: [] }))) !== null);
check('so is one on a subdomain, whatever its case',
  loadGoogleSession('google_meet', env(encode({ cookies: [cookie('SID', 'Accounts.Google.com')], origins: [] }))) !== null);

check('a Meet bot with a session takes the signed-in lobby', joinsSignedInToGoogle('google_meet', env(SIGNED_IN)));
check('a Meet bot without one takes the guest lobby', !joinsSignedInToGoogle('google_meet', env()));
check('a Teams bot never does', !joinsSignedInToGoogle('teams', env(SIGNED_IN)));

console.log('fallsBackToGuest');
check('a Meet bot on a saved session joins as a guest when the session has ended', fallsBackToGuest('google_meet', false, env(SIGNED_IN)));
check('a bot on a restored browser profile does not: that mode fails closed', !fallsBackToGuest('google_meet', true, env(SIGNED_IN)));
check('a bot without a session has nothing to fall back from', !fallsBackToGuest('google_meet', false, env()));
check('a Teams bot never does', !fallsBackToGuest('teams', false, env(SIGNED_IN)));

console.log(`\n${failed === 0 ? 'all passed' : `${failed} failed`}`);
if (failed) process.exit(1);
