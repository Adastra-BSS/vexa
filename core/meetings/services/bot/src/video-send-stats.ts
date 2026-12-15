/**
 * What the bot's outgoing video is doing, in numbers, in the bot's log.
 *
 * The logo camera is a video stream, and a meeting shows a stalled stream as a blurred tile with
 * a spinner. From outside, three different faults look the same: the page stopped producing
 * frames, the browser stopped encoding or sending them, or the frames left and the platform did
 * not pass them on. The page's own log says nothing about any of them. This script reads the
 * browser's WebRTC statistics for every connection that sends video and prints them, so the
 * minutes of a reported stall can be read back afterwards:
 *   - draws stop growing: the page did not redraw the logo;
 *   - draws grow, source_frames or encoded do not: the capture or the encoder stalled;
 *   - sent and bytes grow as usual: the stream left the bot and the fault is past it.
 *
 * A stall has come both right after a connection was built and in the middle of a long call, and
 * lasts a few minutes, so a connection is looked at at the same pace for its whole life.
 *
 * It only observes. Each line is one JSON object after VIDEO_SEND_STATS_PREFIX, printed through
 * the page console, which capture-bridge forwards to stdout.
 */

/** What every report line starts with; the JSON follows it. */
export const VIDEO_SEND_STATS_PREFIX = '[vexabrowser] video-send ';

export interface VideoSendStatsOptions {
  /** Time between looks at the connections. */
  intervalMs?: number;
  /** The most lines one page prints: a bound on what a page that misbehaves can put on stdout. */
  maxReports?: number;
}

/**
 * The init script. With the defaults a connection is reported every 10 seconds, which is one
 * line each time on a platform that sends on one slot, and the cap is reached after 14 hours.
 */
export function videoSendStatsInitScript(options: VideoSendStatsOptions = {}): string {
  const { intervalMs = 10_000, maxReports = 5000 } = options;
  return `(() => {
  if (window.__vexaVideoSendStats || typeof window.RTCPeerConnection !== 'function') return;
  window.__vexaVideoSendStats = true;
  const PREFIX = ${JSON.stringify(VIDEO_SEND_STATS_PREFIX)};
  let left = ${Number(maxReports)};
  const say = (report) => {
    if (left-- > 0) { try { console.log(PREFIX + JSON.stringify(report)); } catch (e) {} }
  };
  // Every connection the page builds, numbered in the order it built them: a Teams guest gets one
  // in the lobby and another on admission, and the number tells their lines apart.
  let connections = [];
  let built = 0;
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, { construct: (target, args, newTarget) => {
    const pc = Reflect.construct(target, args, newTarget);
    connections.push({ pc, id: ++built, born: Date.now(), sentVideo: false });
    return pc;
  } });
  const whole = (value) => (typeof value === 'number' ? Math.round(value) : undefined);
  const look = async (entry) => {
    const pc = entry.pc;
    const age = Math.round((Date.now() - entry.born) / 1000);
    if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
      connections = connections.filter((other) => other !== entry);
      // Its end is worth a line only if its video was being reported.
      if (entry.sentVideo) say({ pc: entry.id, age_s: age, conn: 'closed' });
      return;
    }
    let stats;
    try { stats = await pc.getStats(); } catch (e) { return; }
    const outbound = [];
    let source;
    let route;
    stats.forEach((stat) => {
      if (stat.type === 'outbound-rtp' && stat.kind === 'video') outbound.push(stat);
      if (stat.type === 'media-source' && stat.kind === 'video') source = stat;
      if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') route = stat;
    });
    // A connection that sends no video has nothing to say here, however long it lives.
    if (!outbound.length) return;
    entry.sentVideo = true;
    const md = navigator.mediaDevices;
    // A meeting page holds more video slots than it uses: Teams keeps nine and sends on one. Only
    // the slots that have sent anything are worth a line each, which keeps the layers of a
    // simulcast apart. While none has, one line still says the connection is there and silent.
    const sending = outbound.filter((rtp) => rtp.framesSent > 0);
    for (const rtp of sending.length ? sending : outbound.slice(0, 1)) {
      say({
        pc: entry.id,
        age_s: age,
        conn: pc.connectionState,
        ice: pc.iceConnectionState,
        slots: outbound.length,
        draws: md ? md.__vexaLogoCameraDraws : undefined,
        source_frames: source ? source.frames : undefined,
        source_fps: source ? whole(source.framesPerSecond) : undefined,
        rid: rtp.rid,
        active: rtp.active,
        encoded: rtp.framesEncoded,
        sent: rtp.framesSent,
        key: rtp.keyFramesEncoded,
        bytes: rtp.bytesSent,
        w: rtp.frameWidth,
        h: rtp.frameHeight,
        fps: whole(rtp.framesPerSecond),
        limit: rtp.qualityLimitationReason,
        target_bps: whole(rtp.targetBitrate),
        pli: rtp.pliCount,
        fir: rtp.firCount,
        nack: rtp.nackCount,
        encoder: rtp.encoderImplementation,
        out_bps: route ? whole(route.availableOutgoingBitrate) : undefined,
        rtt_ms: route && typeof route.currentRoundTripTime === 'number' ? Math.round(route.currentRoundTripTime * 1000) : undefined,
      });
    }
  };
  setInterval(() => { for (const entry of connections.slice()) look(entry); }, ${Number(intervalMs)});
})();`;
}
