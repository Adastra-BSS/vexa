/** The table of call end codes and the evidence behind an unmapped one. Run: npx tsx src/call-end.test.ts */
import { isClientTypeBlock, isLobbyDenial, removalKind } from './call-end.js';
import { check, finish } from './test-page.js';

const quiet = { emptySince: 0, now: 60_000 };
const busy = { lastHeardAt: 59_000, now: 60_000 };
const cases: Array<[number, number, string]> = [
  [0, 5000, 'removed_by_participant'], [0, 5300, 'removed_by_participant'],
  [0, 4097, 'ended'], [0, 5003, 'ended'], [0, 7000, 'ended'],
  [410, 3101, 'connection_lost'], [410, 301005, 'connection_lost'], [496, 7, 'connection_lost'], [490, 4502, 'connection_lost'], [0, 4521, 'connection_lost'],
];
for (const [code, subCode, kind] of cases) {
  const kinds = [removalKind({ code, subCode }, quiet), removalKind({ code, subCode }, busy)];
  check(`${code}/${subCode} is ${kind} whatever the evidence`, kinds.every((k) => k === kind), kinds);
}
const unknown = { code: 777, subCode: 999 };
check('unknown, empty and silent for 30 s: ended', removalKind(unknown, { emptySince: 30_000, lastHeardAt: 30_000, now: 60_000 }) === 'ended');
check('unknown, never heard anyone: ended', removalKind(unknown, quiet) === 'ended');
check('unknown, emptied a moment ago: connection_lost', removalKind(unknown, { emptySince: 30_001, now: 60_000 }) === 'connection_lost');
check('unknown, still heard: connection_lost', removalKind(unknown, { emptySince: 0, lastHeardAt: 30_001, now: 60_000 }) === 'connection_lost');
check('unknown, someone there: connection_lost', removalKind(unknown, { now: 60_000 }) === 'connection_lost');
check('no code at all: decided by the evidence', removalKind({}, busy) === 'connection_lost');
check('lobby denial', isLobbyDenial({ code: 403, subCode: 5854 }) && isLobbyDenial({ code: 0, subCode: 5300 }) && !isLobbyDenial({ code: 0, subCode: 4097 }));
check('client type block', isClientTypeBlock({ code: 403 }) && !isClientTypeBlock({ code: 410 }));
finish('acs call end');
