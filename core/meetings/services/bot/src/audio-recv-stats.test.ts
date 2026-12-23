/**
 * The audio receive statistics reporter, run against stub peer connections (no browser).
 *
 * The script is evaluated in a bare context that holds what it reads off a page: the peer
 * connections the remote-audio hook collected, a console and a timer. Each look must put one
 * line per connection that receives audio, with the numbers that tell three cases apart (nothing
 * is sent, silence is sent, sound arrives), say nothing about a connection that receives none,
 * and stop after its cap.
 * Run: npx tsx src/audio-recv-stats.test.ts
 */
import vm from 'node:vm';
import { AUDIO_RECV_STATS_PREFIX, audioRecvStatsInitScript } from './audio-recv-stats.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

type Stat = Record<string, unknown>;
const connection = (stats: Stat[], state = 'connected') => ({
  connectionState: state,
  getStats: async () => ({ forEach: (visit: (stat: Stat) => void) => stats.forEach(visit) }),
});

/** Runs the script over `connections` and returns its report lines after `looks` timer ticks. */
async function reportsOf(connections: unknown[], looks: number, script = audioRecvStatsInitScript()): Promise<Stat[]> {
  const lines: string[] = [];
  let tick: (() => void) | undefined;
  const window: Record<string, unknown> = { __vexa_peer_connections: connections };
  vm.runInNewContext(script, {
    window,
    console: { log: (line: string) => lines.push(line) },
    setInterval: (fn: () => void) => { tick = fn; return 1; },
  });
  for (let i = 0; i < looks; i++) {
    tick?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return lines
    .filter((line) => line.startsWith(AUDIO_RECV_STATS_PREFIX))
    .map((line) => JSON.parse(line.slice(AUDIO_RECV_STATS_PREFIX.length)));
}

(async () => {
  console.log('a connection that receives audio');
  const heard = await reportsOf(
    [
      connection([
        { type: 'inbound-rtp', kind: 'audio', packetsReceived: 100, bytesReceived: 9000, packetsLost: 1, audioLevel: 0.2, totalAudioEnergy: 0.5, totalSamplesReceived: 48000, concealedSamples: 10, silentConcealedSamples: 4 },
        { type: 'inbound-rtp', kind: 'audio', packetsReceived: 50, bytesReceived: 1000, packetsLost: 0, audioLevel: 0, totalAudioEnergy: 0, totalSamplesReceived: 48000, concealedSamples: 0, silentConcealedSamples: 0 },
        { type: 'inbound-rtp', kind: 'video', packetsReceived: 999, bytesReceived: 99999 },
        { type: 'media-playout', kind: 'audio', totalSamplesCount: 96000 },
      ]),
    ],
    1,
  );
  check('one line for the connection', heard.length === 1, JSON.stringify(heard));
  const line = heard[0] ?? {};
  check('the connection is numbered and its state given', line.pc === 1 && line.conn === 'connected', JSON.stringify(line));
  check('audio receivers are counted, video ones are not', line.receivers === 2, JSON.stringify(line));
  check('packets, bytes and losses are summed over the receivers', line.packets === 150 && line.bytes === 10000 && line.lost === 1, JSON.stringify(line));
  check('the loudest level and the summed energy say whether it is sound', line.level === 0.2 && line.energy === 0.5, JSON.stringify(line));
  check('decoded and concealed samples say whether it is being played out', line.samples === 96000 && line.concealed === 10 && line.silent_concealed === 4, JSON.stringify(line));
  check('the playout count says whether the browser has an audio output running', line.playout === 96000, JSON.stringify(line));

  console.log('connections with nothing to say');
  const quiet = await reportsOf(
    [connection([{ type: 'outbound-rtp', kind: 'video', packetsSent: 5 }]), connection([], 'closed')],
    2,
  );
  check('a connection that receives no audio prints nothing', quiet.length === 0, JSON.stringify(quiet));

  console.log('a page with no connection registry');
  const lines: string[] = [];
  vm.runInNewContext(audioRecvStatsInitScript(), {
    window: {},
    console: { log: (l: string) => lines.push(l) },
    setInterval: (fn: () => void) => { fn(); return 1; },
  });
  check('it stays silent and does not throw', lines.length === 0);

  console.log('the cap');
  const capped = await reportsOf(
    [connection([{ type: 'inbound-rtp', kind: 'audio', packetsReceived: 1, bytesReceived: 1 }])],
    5,
    audioRecvStatsInitScript({ maxReports: 2 }),
  );
  check('no more lines than the cap', capped.length === 2, String(capped.length));

  if (failed) {
    console.error(`\naudio-recv-stats: ${failed} check(s) FAILED`);
    process.exit(1);
  }
  console.log('\naudio-recv-stats: all checks pass');
})();
