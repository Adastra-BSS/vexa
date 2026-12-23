/**
 * The ACS meeting client over a fake page: the join and its refusals, the end of the call, the capture and
 * the billed time. Run: npx tsx src/client.test.ts
 */
import { mock } from 'node:test';
import { MeetingClosedError } from './ports.js';
import { createAcsMeetingClient, type AcsMeetingClientOptions } from './client.js';
import type { CaptureSinks } from './ports.js';
import { check, fakePage, finish, settle } from './test-page.js';

const CREDENTIAL = { token: 'secret-token', userId: '8:acs:bot', endpoint: 'https://acs.example', expiresOn: '2026-01-02T00:00:00Z' };

function setup(over: Partial<AcsMeetingClientOptions> = {}) {
  const fake = fakePage();
  const logs: Array<{ event: string } & Record<string, unknown>> = [];
  const reports: string[] = [];
  const client = createAcsMeetingClient({
    page: fake.page, meetingUrl: 'https://teams.microsoft.com/l/meetup-join/x', botName: 'Notetaker', lobbyTimeoutMs: 900_000,
    fetchCredential: async () => CREDENTIAL, log: (event, fields) => logs.push({ event, ...fields }),
    recordingKey: 'teams/x', recordingTimesliceMs: 15_000, renderHtml: (text) => `<p>${text}</p>`, ...over,
  });
  const join = () => client.join.join((status) => { reports.push(status); });
  return { ...fake, client, logs, reports, join };
}

async function admitted(over: Partial<AcsMeetingClientOptions> = {}) {
  const t = setup(over);
  const joined = t.join();
  await settle();
  t.state('Connecting', 1_000);
  t.state('Connected', 2_000);
  await joined;
  return t;
}

function fakeSinks() {
  const calls: string[] = [];
  const chunks: Array<{ key: string; seq: number; isFinal: boolean; bytes: number }> = [];
  const sinks: CaptureSinks = {
    recording: { chunk: (key, seq, isFinal, _format, bytes) => { chunks.push({ key, seq, isFinal, bytes: bytes.length }); } },
    speakerTimeline: { record: (name, t, end) => { calls.push(`${end ? 'end' : 'speak'}:${name}@${t}`); }, markRecordingStart: (t) => { calls.push(`t0@${t}`); } },
    presence: { observe: (names) => { calls.push(`present:${names.join('+')}`); }, observeCoverage: (named, all) => { calls.push(`named:${named}/${all}`); }, markRecordingStart: () => { /* same clock */ } },
    remoteAudio: {
      ready: () => { calls.push('ready'); }, unavailable: () => { calls.push('unavailable'); },
      observeRemoteEnergy: (e) => { calls.push(`heard:${e}`); }, observeRemoteSource: () => { calls.push('source'); },
      observeRoster: (r) => { calls.push(`roster:${r.participants}/${r.named}/${r.bots}/${r.selfExcluded}`); },
    },
  };
  return { calls, chunks, sinks };
}

// ---- join ----
{
  const t = setup({ fetchCredential: async () => { throw new Error('503 from meeting-api'); } });
  const result = await t.join();
  check('no token: error that names the token', result.outcome === 'error' && result.reason === 'acs_token_unavailable: 503 from meeting-api', result);
  check('no token: nothing was joined', t.commands.length === 0 && t.client.seatSeconds() === undefined, t.commands);
}
{
  const t = setup();
  const joined = t.join();
  await settle();
  check('join: link, name and token reach the page', JSON.stringify(t.ran('join')[0].args) === JSON.stringify({ token: 'secret-token', meetingLink: 'https://teams.microsoft.com/l/meetup-join/x', displayName: 'Notetaker' }), t.ran('join'));
  t.state('Connecting', 1_000);
  t.state('InLobby', 2_000);
  t.state('Connected', 9_000);
  const result = await joined;
  check('lobby, then admitted', result.outcome === 'admitted' && t.reports.join() === 'awaiting_admission,active', t.reports);
  check('every state is logged with its time', t.logs.filter((l) => l.event === 'call_state').map((l) => `${l.state}@${l.at}`).join()
    === 'Connecting@1970-01-01T00:00:01.000Z,InLobby@1970-01-01T00:00:02.000Z,Connected@1970-01-01T00:00:09.000Z', t.logs);
  check('the token is never logged', !JSON.stringify(t.logs).includes('secret-token'));
  check('no picture: the camera stays off', t.ran('showPicture').length === 0);
}

// ---- camera ----
{
  const t = setup({ picture: 'cG5n' });
  const joined = t.join();
  await settle();
  t.state('Connecting', 1_000);
  t.state('InLobby', 2_000);
  await settle();
  check('camera: off in the lobby', t.ran('showPicture').length === 0);
  t.state('Connected', 3_000);
  await joined;
  await settle();
  check('camera: the picture is shown once admitted', JSON.stringify(t.ran('showPicture').map((c) => c.args)) === '[{"png":"cG5n"}]', t.commands);
  check('camera: logged without the picture', t.logs.some((l) => l.event === 'camera_on') && !JSON.stringify(t.logs).includes('cG5n'), t.logs);
}
{
  const t = setup({ picture: 'cG5n' });
  t.answers.showPicture = () => ({ ok: false, message: 'video is not allowed' });
  const joined = t.join();
  await settle();
  t.state('Connected', 1_000);
  const result = await joined;
  await settle();
  check('camera: a meeting that takes no video still gets its bot', result.outcome === 'admitted' && t.reports.at(-1) === 'active', result);
  check('camera: and the log says why', t.logs.some((l) => l.event === 'call_fault' && l.stage === 'camera' && l.reason === 'video is not allowed'), t.logs);
}
{
  const t = setup({ picture: 'cG5n' });
  t.answers.showPicture = () => new Promise(() => { /* never answers */ });
  const joined = t.join();
  await settle();
  t.state('Connected', 1_000);
  check('camera: one that never starts does not hold the join', (await joined).outcome === 'admitted' && t.reports.at(-1) === 'active');
}
{
  const t = setup();
  const joined = t.join();
  await settle();
  mock.timers.enable({ apis: ['setTimeout'] });
  t.state('Connecting', 0);
  t.state('InLobby', 0);
  mock.timers.tick(719_999);
  check('lobby: quiet before 80% of the budget', t.reports.join() === 'awaiting_admission', t.reports);
  mock.timers.tick(1);
  check('lobby: asks for help at 80%', t.reports.join() === 'awaiting_admission,needs_help', t.reports);
  mock.timers.tick(180_000);
  const result = await joined;
  mock.timers.reset();
  await settle();
  check('lobby: the budget ends it as a timeout', result.outcome === 'timeout' && String(result.reason).includes('900 s'), result);
  check('lobby: the bot stops asking', t.ran('hangUp').length === 1, t.commands);
  t.state('Disconnecting', 900_000);
  t.state('Disconnected', 900_400, { code: 0, subCode: 0 });
  check('a 15 min lobby is 900 s of seat time', t.client.seatSeconds() === 900, t.client.seatSeconds());
}
for (const subCode of [5854, 5300]) {
  const t = setup();
  const joined = t.join();
  await settle();
  t.state('InLobby', 0);
  t.state('Disconnected', 10, { code: 403, subCode });
  const result = await joined;
  check(`denied in the lobby (${subCode}): rejected`, result.outcome === 'rejected' && String(result.reason).includes(`subcode=${subCode}`), result);
}
{
  const t = setup();
  const joined = t.join();
  await settle();
  t.state('Connecting', 0);
  t.state('Disconnected', 10, { code: 403, subCode: 1234 });
  const result = await joined;
  check('refused before the lobby: error with the raw codes', result.outcome === 'error' && result.reason === 'acs_join_refused: code=403 subcode=1234', result);
}
{
  const t = setup();
  t.answers.join = () => ({ ok: false, code: 401, message: 'token rejected' });
  const result = await t.join();
  check('the SDK refuses the join itself: error with its words', result.outcome === 'error' && result.reason === 'acs_join_refused: code=401 subcode=none token rejected', result);
}
{
  const t = setup();
  const joined = t.join();
  await settle();
  t.state('Connecting', 0);
  t.crash();
  const result = await joined;
  check('a page that crashes while joining ends the join', result.outcome === 'error', result);
}
{
  mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup();
  const joined = t.join();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.state('Connecting', 0);
  mock.timers.tick(60_000);
  const result = await joined;
  mock.timers.reset();
  check('stuck before the lobby: given up after 60 s', result.outcome === 'error' && String(result.reason).includes('60 s'), result);
}
{
  const t = setup();
  void t.join();
  await settle();
  t.state('InLobby', 0);
  await t.client.join.withdraw('stopped');
  check('withdraw: hangs up and drops the page', t.ran('hangUp').length === 1 && t.page.isClosed(), t.commands);
}
{
  let release!: () => void;
  const t = setup({ fetchCredential: () => new Promise((resolve) => { release = () => resolve(CREDENTIAL); }) });
  const joined = t.join();
  await settle();
  await t.client.join.leave('stopped');
  release();
  await joined;
  check('withdrawn while the token was on its way: never joins', t.ran('join').length === 0, t.commands);
}

// ---- whose failure it was: only the client's own lets another client try ----
{
  const failed = async (over: Partial<AcsMeetingClientOptions>, run: (t: ReturnType<typeof setup>) => void) => {
    const t = setup(over);
    const joined = t.join();
    await settle();
    run(t);
    return (await joined).clientFailed === true;
  };
  const none = () => { /* the join fails by itself */ };
  check('client failure: no token', await failed({ fetchCredential: async () => { throw new Error('503'); } }, none));
  check('not a client failure: the meeting is over', !await failed({ fetchCredential: async () => { throw new MeetingClosedError('404'); } }, none));
  const end = (lobby: boolean, code?: number, subCode?: number) => failed({}, (t) => { t.state(lobby ? 'InLobby' : 'Connecting', 0); t.state('Disconnected', 10, { code, subCode }); });
  check('client failure: Teams takes no such client', await end(false, 403, 5854));
  check('client failure: an unmapped refusal before the lobby', await end(false, 777, 999));
  check('not a client failure: the meeting ended before the lobby', !await end(false, 0, 5003));
  check('client failure: the connection is lost in the lobby', await end(true, 408, 999) && await end(true, 0, 4521));
  check('not a client failure: a person refused the bot', !await end(true, 0, 5854) && !await end(true, 0, 5300));
  check('not a client failure: an unmapped end in the lobby may be a refusal', !await end(true, 777, 999));
  check('client failure: the page crashed in the lobby', await failed({}, (t) => { t.state('InLobby', 0); t.crash(); }));
  check('not a client failure: the bot withdrew', !await failed({}, (t) => { t.state('Connecting', 0); void t.client.join.leave('stopped'); t.state('Disconnected', 10, { code: 0, subCode: 0 }); }));
}

// ---- the end of the call ----
{
  const t = await admitted();
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  check('probe: connected', (await t.client.join.probeCall()).hangupVisible === true);
  t.state('Disconnected', 62_000, { code: 0, subCode: 5300 });
  check('removed by a participant', kinds.join() === 'removed_by_participant', kinds);
  check('the end is logged with its codes', JSON.stringify(t.logs.at(-1)) === JSON.stringify({ event: 'call_ended', code: 0, subcode: 5300, kind: 'removed_by_participant' }), t.logs.at(-1));
  check('probe: no longer connected', (await t.client.join.probeCall()).hangupVisible === false);
  check('seat time without a Disconnecting state', t.client.seatSeconds() === 61, t.client.seatSeconds());
}
{
  const t = await admitted();
  t.state('Disconnected', 3_000, { code: 0, subCode: 4097 });
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  await settle();
  check('an end before anyone watches is still told', kinds.join() === 'ended', kinds);
}
{
  const t = await admitted();
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  t.roster(3_000, { name: 'Ada' });
  t.state('Disconnecting', 100_000);
  t.roster(100_001);
  t.state('Disconnected', 140_000, { code: 777, subCode: 999 });
  check('unknown code: the list the SDK empties on its way out is no evidence', kinds.join() === 'connection_lost', kinds);
}
{
  const t = await admitted();
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  t.roster(3_000, { name: 'Ada', speaking: true });
  t.roster(4_000, { name: 'Fireflies.ai Notetaker' });
  t.state('Disconnected', 40_000, { code: 777, subCode: 999 });
  check('unknown code: only a notetaker left, and silent, is a normal end', kinds.join() === 'ended', kinds);
}
{
  const t = await admitted();
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  t.crash();
  check('a crashed page is a lost connection', kinds.join() === 'connection_lost', kinds);
}
{
  const t = await admitted();
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  t.answers.hangUp = () => { t.state('Disconnecting', 11_000); t.state('Disconnected', 11_100, { code: 0, subCode: 0 }); return { ok: true }; };
  await t.client.join.leave('stopped');
  check('leaving is not a removal', kinds.length === 0 && t.logs.at(-1)?.kind === 'left', t.logs.at(-1));
  check('seat time ends with Disconnecting', t.client.seatSeconds() === 10, t.client.seatSeconds());
}

// ---- capture ----
{
  const t = await admitted();
  const { calls, chunks, sinks } = fakeSinks();
  t.roster(2_000, { name: 'Ada' });
  await t.client.capture.start(sinks);
  check('capture: recording is asked for with its part length', t.ran('startCapture')[0].args.timesliceMs === 15_000, t.commands);
  check('capture: whoever was already there is reported', calls.includes('present:Ada') && calls.includes('roster:1/1/0/true') && calls.includes('ready'), calls);
  calls.length = 0;
  t.send({ type: 'recording-started', at: 2_500 });
  t.send({ type: 'chunk', seq: 0, isFinal: false, mimeType: 'audio/webm;codecs=opus', base64: 'AQID' });
  check('capture: the recording origin', calls.join() === 't0@2500', calls);
  check('capture: parts go to the sink under the meeting key', JSON.stringify(chunks) === JSON.stringify([{ key: 'teams/x', seq: 0, isFinal: false, bytes: 3 }]), chunks);
  calls.length = 0;
  t.roster(3_000, { name: 'Ada', speaking: true }, { name: '', speaking: true }, { name: 'Sana Notetaker' });
  check('capture: a named speaker opens a turn, an unnamed one does not', calls.filter((c) => c.startsWith('speak')).join() === 'speak:Ada@3000', calls);
  check('capture: notetakers count as bots and are not present', calls.includes('present:Ada') && calls.includes('roster:3/2/1/true') && calls.includes('named:2/3'), calls);
  calls.length = 0;
  t.roster(4_000, { name: 'Ada' }, { name: 'Bob', speaking: true });
  check('capture: the turn closes and the next opens', calls.filter((c) => /^(speak|end)/.test(c)).join() === 'end:Ada@4000,speak:Bob@4000', calls);
  calls.length = 0;
  t.send({ type: 'level', at: 4_100, peak: 0.004 });
  t.send({ type: 'level', at: 4_600, peak: 0.2 });
  check('capture: line noise is silence, speech is heard', calls.join() === 'heard:0.2', calls);
  calls.length = 0;
  await t.client.capture.stop();
  await t.client.capture.stop();
  check('capture: stopping closes the open turn, once', calls.filter((c) => c.startsWith('end:Bob')).length === 1 && t.ran('stopCapture').length === 1, calls);
}
{
  const t = await admitted();
  const { calls, sinks } = fakeSinks();
  await t.client.capture.start({ ...sinks, recording: undefined });
  check('capture: nothing is recorded without a sink', !('timesliceMs' in t.ran('startCapture')[0].args), t.commands);
  t.answers.stopCapture = () => { throw new Error('page gone'); };
  await t.client.capture.stop();
  check('capture: stopping survives a page that is gone', calls.at(-1) === 'unavailable', calls);
}
{
  const t = await admitted({ sleep: async () => { /* at once */ } });
  const kinds: Array<string | undefined> = [];
  t.client.join.onRemoval((kind) => kinds.push(kind));
  t.answers.startCapture = () => ({ ok: false, message: 'no audio' });
  const { calls, sinks } = fakeSinks();
  await t.client.capture.start(sinks);
  check('capture: a failed start is logged, never thrown, and hears nothing', t.logs.filter((l) => l.event === 'capture_failed').length === 3 && !calls.includes('ready'), t.logs);
  check('capture: one that never starts loses the meeting', kinds.join() === 'connection_lost' && t.logs.at(-1)?.reason === 'capture_failed', [kinds, t.logs.at(-1)]);
  await t.client.capture.stop();
}
finish('acs client');
