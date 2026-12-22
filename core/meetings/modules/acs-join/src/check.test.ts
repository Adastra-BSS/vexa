/** The four verdicts of the join check. Run: npx tsx src/check.test.ts */
import { checkAcsJoin } from './check.js';
import { check, fakePage, finish, settle } from './test-page.js';

const CREDENTIAL = { token: 't', userId: 'u', endpoint: 'e', expiresOn: '' };
async function run(drive: (fake: ReturnType<typeof fakePage>) => void, fetchCredential = async () => CREDENTIAL, timeoutMs = 50) {
  const fake = fakePage();
  const running = checkAcsJoin({ page: fake.page, meetingUrl: 'https://teams.example/m', botName: 'Check', fetchCredential, timeoutMs });
  await settle();
  drive(fake);
  return { result: await running, fake };
}

for (const state of ['InLobby', 'Connected']) {
  const { result, fake } = await run((f) => { f.state('Connecting', 0); f.state(state, 1); });
  check(`${state}: pass, and it hangs up`, result.verdict === 'pass' && fake.ran('hangUp').length === 1, result);
}
{
  const { result } = await run((f) => f.state('Disconnected', 1, { code: 403, subCode: 77 }));
  check('an authorization refusal: client_type_blocked with its codes', result.verdict === 'client_type_blocked' && result.code === 403 && result.subcode === 77, result);
}
{
  const { result } = await run((f) => f.state('Disconnected', 1, { code: 410, subCode: 3112 }));
  check('any other refusal: refused with its codes', result.verdict === 'refused' && result.code === 410 && result.subcode === 3112, result);
}
{
  const { result } = await run((f) => f.state('Connecting', 1));
  check('nothing in time: timeout', result.verdict === 'timeout' && result.code === null, result);
}
{
  const { result, fake } = await run(() => { /* never joins */ }, async () => { throw new Error('503'); });
  check('no token: refused, and it says so', result.verdict === 'refused' && result.detail === 'acs_token_unavailable: 503' && fake.commands.length === 0, result);
}
finish('acs check');
