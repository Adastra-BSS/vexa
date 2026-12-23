/**
 * The Meet audio tap, run against a stub page (no browser).
 *
 * The script is evaluated in a bare context that holds what it touches: an AudioWorkletNode
 * class, a window and a console. A worklet node that produces audio out of no input is the
 * page's own decoder, and every one of its outputs must end up as a stream in the registry the
 * capture and the recording read; a node that only listens, and the bot's own nodes, must be
 * left alone.
 * Run: npx tsx src/meet-audio-tap.test.ts
 */
import vm from 'node:vm';
import { MEET_AUDIO_TAP_PREFIX, RENDERED_STREAMS_KEY, meetAudioTapInitScript, tapsMeetAudioNode } from './meet-audio-tap.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

console.log('which worklet nodes are the page playing the meeting');
check('a node with outputs and no input is tapped', tapsMeetAudioNode('neteq-processor', 0, 3));
check('whatever the page calls it', tapsMeetAudioNode('renamed-by-google', 0, 1));
check('a node that only listens is not', !tapsMeetAudioNode('audio-analyzer-processor', 5, 0));
check('a node that passes audio through is not', !tapsMeetAudioNode('some-effect', 1, 1));
check('the bot\'s own nodes are not', !tapsMeetAudioNode('vexa-pcm-capture', 0, 1));

interface Connection { to: string; output: number | undefined }

/** A page with the tap installed; returns what it logged, registered and connected. */
function page(): {
  build: (name: string, inputs: number, outputs: number) => { connections: Connection[] };
  lines: string[];
  window: Record<string, unknown>;
  events: string[];
} {
  const lines: string[] = [];
  const events: string[] = [];
  let made = 0;
  const context = {
    state: 'running',
    sampleRate: 48000,
    createMediaStreamDestination: () => ({ kind: 'dest', stream: { id: `stream-${++made}` } }),
    createAnalyser: () => ({ kind: 'analyser', fftSize: 0, getFloatTimeDomainData: () => {} }),
  };
  class AudioWorkletNode {
    context = context;
    connections: Connection[] = [];
    numberOfInputs: number;
    numberOfOutputs: number;
    constructor(_ctx: unknown, _name: string, options: { numberOfInputs: number; numberOfOutputs: number }) {
      this.numberOfInputs = options.numberOfInputs;
      this.numberOfOutputs = options.numberOfOutputs;
    }
    connect(target: { kind: string }, output?: number): void { this.connections.push({ to: target.kind, output }); }
  }
  const window: Record<string, unknown> = {
    AudioWorkletNode,
    dispatchEvent: (event: { type: string }) => { events.push(event.type); return true; },
  };
  vm.runInNewContext(meetAudioTapInitScript(), {
    window,
    console: { log: (line: string) => lines.push(line) },
    setInterval: () => 1,
    clearInterval: () => {},
    Float32Array,
    CustomEvent: class { type: string; constructor(type: string) { this.type = type; } },
  });
  const Node = window.AudioWorkletNode as typeof AudioWorkletNode;
  return {
    build: (name, inputs, outputs) => new Node(context, name, { numberOfInputs: inputs, numberOfOutputs: outputs }),
    get lines() { return lines.filter((line) => line.startsWith(MEET_AUDIO_TAP_PREFIX)); },
    window,
    events,
  };
}

console.log('the page builds its decoder');
{
  const p = page();
  const node = p.build('neteq-processor', 0, 3);
  const streams = p.window[RENDERED_STREAMS_KEY] as Array<{ id: string }>;
  check('every output becomes a stream of its own', Array.isArray(streams) && streams.length === 3, JSON.stringify(streams));
  const toDest = node.connections.filter((c) => c.to === 'dest').map((c) => c.output);
  check('each stream is fed by a different output', JSON.stringify(toDest) === '[0,1,2]', JSON.stringify(node.connections));
  check('the capture and the recording are told a stream arrived', p.events.filter((e) => e === 'vexa:remote-audio-track').length === 3, JSON.stringify(p.events));
  check('the tap is logged with the node\'s name', p.lines.some((l) => l.includes('tapped neteq-processor') && l.includes('outputs=3')), JSON.stringify(p.lines));
}

console.log('the page builds other nodes');
{
  const p = page();
  const analyzer = p.build('audio-analyzer-processor', 5, 0);
  const ours = p.build('vexa-pcm-capture', 1, 1);
  check('nothing is registered', ((p.window[RENDERED_STREAMS_KEY] as unknown[]) ?? []).length === 0);
  check('nothing is connected to them', analyzer.connections.length === 0 && ours.connections.length === 0);
}

console.log('a page that already has streams registered');
{
  const lines: string[] = [];
  const existing = [{ id: 'teams' }];
  const window: Record<string, unknown> = { AudioWorkletNode: class {}, [RENDERED_STREAMS_KEY]: existing };
  vm.runInNewContext(meetAudioTapInitScript(), { window, console: { log: (l: string) => lines.push(l) }, setInterval: () => 1, clearInterval: () => {}, Float32Array });
  check('the registry is kept, not replaced', window[RENDERED_STREAMS_KEY] === existing);
}

if (failed) {
  console.error(`\nmeet-audio-tap: ${failed} check(s) FAILED`);
  process.exit(1);
}
console.log('\nmeet-audio-tap: all checks pass');
