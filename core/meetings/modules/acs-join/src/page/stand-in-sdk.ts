/**
 * The ACS SDKs as the call page uses them, without a call: build this in their place and a test decides,
 * through `window.standIn`, who is in the call and what they send. Audio is real: tones, as MediaStreams.
 */
type Listener = (payload: never) => void;
class Emitter {
  private listeners = new Map<string, Set<Listener>>();
  on(name: string, fn: Listener): void { this.listeners.set(name, (this.listeners.get(name) ?? new Set()).add(fn)); }
  fire(name: string, payload: unknown = undefined): void { for (const fn of this.listeners.get(name) ?? []) fn(payload as never); }
}

let context: AudioContext | undefined;
function tone(): MediaStream {
  context ??= new AudioContext();
  const oscillator = context.createOscillator();
  const output = context.createMediaStreamDestination();
  oscillator.connect(output);
  oscillator.start();
  return output.stream;
}

class Stream {
  media = tone();
  constructor(public failures = 0) { /* fails this many times before it answers */ }
  async getMediaStream(): Promise<MediaStream> {
    if (this.failures > 0) { this.failures--; throw new Error('the stream is not ready'); }
    return this.media;
  }
  /** A track that joins a stream already handed out; the browser announces only the ones it adds itself. */
  addTrack(): void {
    const [track] = tone().getAudioTracks();
    this.media.addTrack(track);
    this.media.dispatchEvent(new MediaStreamTrackEvent('addtrack', { track }));
  }
  endTracks(): void { this.media.getTracks().forEach((t) => t.stop()); }
}

class StandInCall extends Emitter {
  state = 'Connecting';
  callEndReason: { code: number; subCode: number } | undefined;
  remoteParticipants: unknown[] = [];
  remoteAudioStreams: Stream[] = [];
  enter(state: string): void { this.state = state; this.fire('stateChanged'); }
  addStream(failures = 0): Stream {
    const stream = new Stream(failures);
    this.remoteAudioStreams.push(stream);
    this.fire('remoteAudioStreamsUpdated', { added: [stream], removed: [] });
    return stream;
  }
  removeStream(stream: Stream): void {
    stream.endTracks();
    this.remoteAudioStreams = this.remoteAudioStreams.filter((s) => s !== stream);
    this.fire('remoteAudioStreamsUpdated', { added: [], removed: [stream] });
  }
  async hangUp(): Promise<void> { this.enter('Disconnected'); }
}

const call = new StandInCall();
(window as unknown as Record<string, unknown>).standIn = call;

export class CallClient {
  async createCallAgent() { return { join: () => call }; }
  async getDeviceManager() { return { async askDevicePermission() { /* granted */ } }; }
}
export class LocalVideoStream { /* never shown */ }
export class AzureCommunicationTokenCredential { /* never read */ }
export class ChatClient { /* never opened */ }
export const getIdentifierRawId = (identifier: { id: string }): string => identifier.id;
