/**
 * Meet's own playback, tapped where the page produces it.
 *
 * Meet can play a call without the WebRTC tracks and without any media element: it pulls the
 * encoded audio off each receiver (`createEncodedStreams`), decodes it in an AudioWorklet of its
 * own (`neteq-processor`, no inputs, one output per audio receiver) and plays that. The tracks
 * the remote-audio hook mirrors then carry digital silence while packets keep arriving, and the
 * page holds no <audio> element (2026-12-18 to 2026-12-21: a signed-in bot recorded silence in
 * calls a person could hear; `audio-recv` showed packets with no sample decoded, `media-path`
 * showed the encoded streams and the worklet node). Teams' newer stack does the same and is
 * tapped at its renderer node in capture-bridge.
 *
 * This script connects every output of such a node to a MediaStream of its own and puts the
 * streams in the registry the recording mix already reads for Teams; the per-channel capture
 * reads the same registry. A page on the older path builds no such node, and nothing changes
 * for it. The level lines say whether each output carries sound.
 */

/** What every line of the tap starts with. */
export const MEET_AUDIO_TAP_PREFIX = '[vexabrowser] meet-audio-tap ';

/** The page-side registry of streams tapped off a page's own playback. The name is older than
 *  Meet's use of it: @vexa/record-chunker reads it under this name. */
export const RENDERED_STREAMS_KEY = '__vexaTeamsRenderedStreams';

/**
 * Whether a worklet node is the page playing the meeting: it produces audio and takes none in.
 * Decided on the shape and not on Meet's name for it, which is Google's to change; the bot's own
 * capture nodes are never tapped. Serialised into the page script, so it must stay self-contained.
 */
export function tapsMeetAudioNode(name: string, inputs: number, outputs: number): boolean {
  return inputs === 0 && outputs > 0 && name.indexOf('vexa-') !== 0;
}

/** The init script. Must run before the page builds its audio graph. */
export function meetAudioTapInitScript(): string {
  return `(() => {
  if (window.__vexaMeetAudioTapInstalled || typeof window.AudioWorkletNode !== 'function') return;
  window.__vexaMeetAudioTapInstalled = true;
  const KEY = ${JSON.stringify(RENDERED_STREAMS_KEY)};
  const PREFIX = ${JSON.stringify(MEET_AUDIO_TAP_PREFIX)};
  window[KEY] = window[KEY] || [];
  const taps = ${tapsMeetAudioNode.toString()};
  let left = 80;
  const say = (m) => { if (left-- > 0) { try { console.log(PREFIX + m); } catch (e) {} } };
  window.AudioWorkletNode = new Proxy(window.AudioWorkletNode, { construct: (target, args, newTarget) => {
    const node = Reflect.construct(target, args, newTarget);
    const name = String(args && args[1]);
    try {
      if (!taps(name, node.numberOfInputs, node.numberOfOutputs)) return node;
      const ctx = node.context;
      const analysers = [];
      for (let output = 0; output < node.numberOfOutputs; output++) {
        // One stream per output: each is a separate channel of the call, and a MediaStream
        // destination would otherwise take output 0 alone.
        const dest = ctx.createMediaStreamDestination();
        node.connect(dest, output);
        window[KEY].push(dest.stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        node.connect(analyser, output);
        analysers.push(analyser);
        // The recording mix connects a new track on this event instead of on its next rescan.
        try { window.dispatchEvent(new CustomEvent('vexa:remote-audio-track')); } catch (e) {}
      }
      say('tapped ' + name + ' outputs=' + node.numberOfOutputs + ' ctx=' + ctx.state + '@' + ctx.sampleRate);
      const buf = new Float32Array(2048);
      const peaks = analysers.map(() => 0);
      let ticks = 0;
      const timer = setInterval(() => {
        analysers.forEach((analyser, i) => {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let k = 0; k < buf.length; k++) sum += buf[k] * buf[k];
          peaks[i] = Math.max(peaks[i], Math.sqrt(sum / buf.length));
        });
        if (++ticks % 10 === 0) {
          say('level ' + name + ' ' + peaks.map((p, i) => 'out' + i + '=' + p.toFixed(4)).join(' ') + ' ctx=' + ctx.state);
          peaks.fill(0);
        }
        if (ticks > 600) clearInterval(timer);
      }, 500);
    } catch (e) { say('tap failed ' + name + ': ' + e); }
    return node;
  } });
})();`;
}
