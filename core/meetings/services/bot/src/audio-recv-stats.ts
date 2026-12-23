/**
 * What the bot's incoming audio is doing, in numbers, in the bot's log.
 *
 * A bot that hears nothing looks the same from the page whatever the cause: the tracks are there
 * and carry zeros. On 2026-12-18 a signed-in Meet bot sat in a call a person could hear, tapped
 * three live audio tracks and recorded silence. The browser's WebRTC statistics tell the causes
 * apart, read per connection:
 *   - packets do not grow: the platform sends the bot no audio;
 *   - packets grow, energy stays 0: audio arrives and it is silence;
 *   - energy grows: sound arrives and is decoded, and the fault is in the tap after it;
 *   - samples or playout do not grow: the browser is not pulling audio out of the decoder, which
 *     is what a container with no working audio output looks like.
 *
 * It only observes, and it does not patch RTCPeerConnection: it reads the connections the
 * remote-audio hook already collects (`window.__vexa_peer_connections`), so it reports only where
 * that hook is installed. Each line is one JSON object after AUDIO_RECV_STATS_PREFIX, printed
 * through the page console, which capture-bridge forwards to stdout.
 */

/** What every report line starts with; the JSON follows it. */
export const AUDIO_RECV_STATS_PREFIX = '[vexabrowser] audio-recv ';

export interface AudioRecvStatsOptions {
  /** Time between looks at the connections. */
  intervalMs?: number;
  /** The most lines one page prints: a bound on what a page that misbehaves can put on stdout. */
  maxReports?: number;
}

/** The init script. With the defaults a connection is reported every 10 seconds. */
export function audioRecvStatsInitScript(options: AudioRecvStatsOptions = {}): string {
  const { intervalMs = 10_000, maxReports = 5000 } = options;
  return `(() => {
  if (window.__vexaAudioRecvStats) return;
  window.__vexaAudioRecvStats = true;
  const PREFIX = ${JSON.stringify(AUDIO_RECV_STATS_PREFIX)};
  let left = ${Number(maxReports)};
  const say = (report) => {
    if (left-- > 0) { try { console.log(PREFIX + JSON.stringify(report)); } catch (e) {} }
  };
  const sum = (stats, field) => stats.reduce((total, stat) => total + (typeof stat[field] === 'number' ? stat[field] : 0), 0);
  const rounded = (value) => Math.round(value * 10000) / 10000;
  const look = async (pc, id) => {
    if (!pc || typeof pc.getStats !== 'function' || pc.connectionState === 'closed') return;
    let stats;
    try { stats = await pc.getStats(); } catch (e) { return; }
    const inbound = [];
    const playout = [];
    stats.forEach((stat) => {
      if (stat.type === 'inbound-rtp' && stat.kind === 'audio') inbound.push(stat);
      if (stat.type === 'media-playout') playout.push(stat);
    });
    // A connection that receives no audio has nothing to say here, however long it lives.
    if (!inbound.length) return;
    say({
      pc: id,
      conn: pc.connectionState,
      receivers: inbound.length,
      packets: sum(inbound, 'packetsReceived'),
      bytes: sum(inbound, 'bytesReceived'),
      lost: sum(inbound, 'packetsLost'),
      level: rounded(inbound.reduce((loudest, stat) => Math.max(loudest, typeof stat.audioLevel === 'number' ? stat.audioLevel : 0), 0)),
      energy: rounded(sum(inbound, 'totalAudioEnergy')),
      samples: sum(inbound, 'totalSamplesReceived'),
      concealed: sum(inbound, 'concealedSamples'),
      silent_concealed: sum(inbound, 'silentConcealedSamples'),
      playout: sum(playout, 'totalSamplesCount'),
    });
  };
  setInterval(() => {
    const connections = Array.isArray(window.__vexa_peer_connections) ? window.__vexa_peer_connections : [];
    connections.forEach((pc, index) => { look(pc, index + 1); });
  }, ${Number(intervalMs)});
})();`;
}
