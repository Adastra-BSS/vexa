/**
 * The call page: joins one meeting as an ACS participant, muted, with at most a still picture as its
 * camera, and reports what happens (protocol.ts). It holds no policy, so that all of it can be tested in Node without a browser.
 */
import { CallClient, LocalVideoStream, type Call, type CallAgent, type RemoteAudioStream, type RemoteParticipant } from '@azure/communication-calling';
import { AzureCommunicationTokenCredential, getIdentifierRawId, type CommunicationIdentifier } from '@azure/communication-common';
import { ChatClient, type ChatThreadClient } from '@azure/communication-chat';
import { createRecordingTap, type RecordingTap } from '@vexa/record-chunker';
import { followLive } from './chat-live.js';
import { COMMANDS_OBJECT, EVENT_BINDING, type PageChatMessage, type PageCommands, type PageEvent, type PageFailure } from '../protocol.js';

const HANGUP_WAIT_MS = 4_000;
const LEVEL_INTERVAL_MS = 500;
const ATTACH_RETRY_MS = 2_000;
const RECORDER_START_MS = 3_000;
const CHAT_PAGE_SIZE = 50;
/** Enough for a still picture, and cheap to encode. */
const PICTURE_FPS = 5;

const win = window as unknown as Record<string, unknown>;
const emit = (event: PageEvent): Promise<void> => (win[EVENT_BINDING] as (e: PageEvent) => Promise<void>)(event);
const report = (event: PageEvent): void => { void emit(event).catch(() => { /* Node is gone; nobody is left to tell */ }); };

const failure = (e: unknown): PageFailure => {
  const error = e as { code?: unknown; subCode?: unknown; statusCode?: unknown; message?: unknown };
  const code = typeof error?.code === 'number' ? error.code : typeof error?.statusCode === 'number' ? error.statusCode : undefined;
  return {
    ok: false,
    message: String(error?.message ?? e).slice(0, 300),
    ...(code !== undefined ? { code } : {}),
    ...(typeof error?.subCode === 'number' ? { subCode: error.subCode } : {}),
  };
};
const fault = (stage: string, e: unknown): void => report({ type: 'fault', stage, message: failure(e).message });
const idOf = (identifier: CommunicationIdentifier): string => getIdentifierRawId(identifier);

let credential: AzureCommunicationTokenCredential | undefined;
let agent: CallAgent | undefined;
let call: Call | undefined;

// ---- who is in the call ------------------------------------------------------------------------

function reportRoster(): void {
  if (!call) return;
  // Someone waiting in the lobby is listed, but is not in the meeting.
  const present = call.remoteParticipants.filter((p) => p.state !== 'InLobby' && p.state !== 'Disconnected');
  report({
    type: 'roster', at: Date.now(),
    participants: present.map((p) => ({ id: idOf(p.identifier), name: (p.displayName ?? '').trim(), speaking: p.isSpeaking })),
  });
}

function watchParticipant(participant: RemoteParticipant): void {
  participant.on('stateChanged', reportRoster);
  participant.on('displayNameChanged', reportRoster);
  participant.on('isSpeakingChanged', reportRoster);
}

// ---- remote audio ------------------------------------------------------------------------------

/** All remote audio in one mono stream. It runs from the first capture on, silent while nobody is
 *  there, so a recording has one timeline however often the meeting's own stream comes and goes. */
interface AudioMix { context: AudioContext; analyser: AnalyserNode; output: MediaStreamAudioDestinationNode }
let mix: AudioMix | undefined;
const attaching = new Set<RemoteAudioStream>();
const sources = new Map<RemoteAudioStream, { nodes: MediaStreamAudioSourceNode[]; element: HTMLAudioElement }>();
let levelTimer: ReturnType<typeof setInterval> | undefined;
let recorder: RecordingTap | undefined;

async function openMix(): Promise<AudioMix> {
  if (mix) return mix;
  const context = new AudioContext({ sampleRate: 48_000 });
  const analyser = context.createAnalyser();
  // 0.68 s at 48 kHz: longer than the level interval, so no sample goes unseen between two reads.
  analyser.fftSize = 32_768;
  const output = context.createMediaStreamDestination();
  output.channelCount = 1;
  analyser.connect(output);
  const silence = context.createConstantSource();
  silence.offset.value = 0;
  silence.connect(analyser);
  silence.start();
  mix = { context, analyser, output };
  await context.resume();
  return mix;
}

const inTheCall = (stream: RemoteAudioStream): boolean => call?.remoteAudioStreams.includes(stream) ?? false;

/** The stream's sound, asked for until the SDK has it or the stream is gone. */
async function mediaOf(stream: RemoteAudioStream): Promise<MediaStream | undefined> {
  for (let told = false; inTheCall(stream);) {
    try { return await stream.getMediaStream(); } catch (e) {
      if (!told) fault('audio', e);
      told = true;
      await new Promise((resolve) => { setTimeout(resolve, ATTACH_RETRY_MS); });
    }
  }
  return undefined;
}

async function attach(stream: RemoteAudioStream): Promise<void> {
  if (!mix || sources.has(stream) || attaching.has(stream)) return;
  attaching.add(stream);
  const media = await mediaOf(stream).finally(() => attaching.delete(stream));
  if (!media || !inTheCall(stream)) return;
  // Chromium feeds a remote WebRTC stream into WebAudio only while a media element plays it too.
  const element = document.createElement('audio');
  element.muted = true;
  element.autoplay = true;
  element.srcObject = media;
  document.body.appendChild(element);
  const { context, analyser } = mix;
  const source = { nodes: [] as MediaStreamAudioSourceNode[], element };
  // A source node plays one track of its stream, whichever it picks, so each track gets a node.
  const connect = (track: MediaStreamTrack): void => {
    if (track.kind !== 'audio') return;
    const node = context.createMediaStreamSource(new MediaStream([track]));
    node.connect(analyser);
    source.nodes.push(node);
  };
  media.getAudioTracks().forEach(connect);
  media.addEventListener('addtrack', ({ track }) => connect(track));
  sources.set(stream, source);
}

function detach(stream: RemoteAudioStream): void {
  const source = sources.get(stream);
  if (!source) return;
  source.nodes.forEach((node) => node.disconnect());
  source.element.remove();
  sources.delete(stream);
}

function attachAll(): void {
  for (const stream of call?.remoteAudioStreams ?? []) attach(stream).catch((e) => fault('audio', e));
}

function reportLevel({ analyser }: AudioMix): void {
  const samples = new Float32Array(analyser.fftSize);
  levelTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    report({ type: 'level', at: Date.now(), peak });
  }, LEVEL_INTERVAL_MS);
}

// ---- camera ------------------------------------------------------------------------------------

/** A video of one still picture. A canvas gives a frame only when it is drawn on, so it is redrawn for
 *  as long as the page lives. */
async function pictureStream(png: string): Promise<MediaStream> {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d')!;
  const draw = (): void => context.drawImage(image, 0, 0);
  draw();
  setInterval(draw, 1_000 / PICTURE_FPS);
  return canvas.captureStream(PICTURE_FPS);
}

// ---- chat --------------------------------------------------------------------------------------

let chatClient: ChatClient | undefined;
let chatThread: ChatThreadClient | undefined;

function openChat(endpoint: string): ChatThreadClient {
  if (chatThread) return chatThread;
  const threadId = call?.info?.threadId;
  if (!threadId || !credential) throw new Error('the call has no chat thread');
  chatClient = new ChatClient(endpoint, credential);
  chatThread = chatClient.getChatThreadClient(threadId);
  return chatThread;
}

// ---- commands ----------------------------------------------------------------------------------

const commands: PageCommands = {
  async join({ token, meetingLink, displayName }) {
    credential = new AzureCommunicationTokenCredential(token);
    const client = new CallClient();
    agent = await client.createCallAgent(credential, { displayName });
    // The SDK joins with a microphone even when muted; the browser hands it a fake one.
    await (await client.getDeviceManager()).askDevicePermission({ audio: true, video: false });
    const joined = agent.join({ meetingLink }, { audioOptions: { muted: true } });
    call = joined;
    let last = '';
    const reportState = (): void => {
      if (joined.state === last) return;
      last = joined.state;
      const end = joined.callEndReason;
      report({ type: 'state', state: joined.state, at: Date.now(), ...(end ? { code: end.code, subCode: end.subCode } : {}) });
      if (joined.state === 'Connected') { attachAll(); reportRoster(); }
    };
    joined.on('stateChanged', reportState);
    joined.on('remoteParticipantsUpdated', ({ added }) => { added.forEach(watchParticipant); reportRoster(); });
    joined.on('remoteAudioStreamsUpdated', ({ removed }) => { removed.forEach(detach); attachAll(); });
    joined.remoteParticipants.forEach(watchParticipant);
    reportState();
    return { ok: true };
  },

  async showPicture({ png }) {
    if (!call) throw new Error('there is no call');
    await call.startVideo(new LocalVideoStream(await pictureStream(png)));
    return { ok: true };
  },

  async hangUp() {
    const current = call;
    if (current && current.state !== 'Disconnected') {
      const gone = new Promise<void>((resolve) => {
        current.on('stateChanged', () => { if (current.state === 'Disconnected') resolve(); });
        setTimeout(resolve, HANGUP_WAIT_MS);
      });
      await current.hangUp();
      await gone;
    }
    return { ok: true };
  },

  async startCapture({ timesliceMs }) {
    const audio = await openMix();
    attachAll();
    if (!levelTimer) reportLevel(audio);
    if (timesliceMs && !recorder) {
      let started = false;
      let onStart = (): void => { /* nobody waits yet */ };
      const tap = createRecordingTap({
        stream: audio.output.stream,
        timesliceMs,
        onStarted: () => { started = true; onStart(); report({ type: 'recording-started', at: Date.now() }); },
        onChunk: async ({ chunkSeq, isFinal, mimeType, base64 }) => {
          if (isFinal && recorder === tap) fault('recorder', 'the recorder stopped by itself');
          await emit({ type: 'chunk', seq: chunkSeq, isFinal, mimeType, base64 });
          return true;
        },
      });
      recorder = tap;
      await tap.start();
      // The tap logs a recorder it cannot build and returns, so only the start itself tells.
      if (!started) await new Promise<void>((resolve) => { onStart = resolve; setTimeout(resolve, RECORDER_START_MS); });
      if (!started) { recorder = undefined; await tap.stop(); throw new Error('the recorder did not start'); }
    }
    return { ok: true };
  },

  async stopCapture() {
    clearInterval(levelTimer);
    levelTimer = undefined;
    const current = recorder;
    recorder = undefined;
    await current?.stop();
    return { ok: true };
  },

  async recentChat({ endpoint }) {
    const thread = openChat(endpoint);
    const messages: PageChatMessage[] = [];
    for await (const m of thread.listMessages({ maxPageSize: CHAT_PAGE_SIZE })) {
      messages.push({
        id: m.id, type: m.type, content: m.content?.message ?? '', createdOn: new Date(m.createdOn).toISOString(),
        senderId: m.sender ? idOf(m.sender) : '', sender: m.senderDisplayName ?? '',
      });
      if (messages.length >= CHAT_PAGE_SIZE) break;
    }
    return { ok: true, messages };
  },

  async followChat() {
    if (!chatClient) throw new Error('the chat is not open');
    try { await followLive(chatClient, (message) => report({ type: 'chat', message })); }
    catch (e) { fault('chat_live', e); throw e; }
    return { ok: true };
  },

  async postChat({ html, displayName }) {
    if (!chatThread) throw new Error('the chat is not open');
    await chatThread.sendMessage({ content: html }, { senderDisplayName: displayName, type: 'html' });
    return { ok: true };
  },

  async closeChat() {
    await chatClient?.stopRealtimeNotifications();
    return { ok: true };
  },
};

// An SDK error reaches Node with its code and subcode only as a value: a rejection keeps just the text.
win[COMMANDS_OBJECT] = Object.fromEntries(Object.entries(commands).map(([name, run]) => [
  name, async (args: never) => { try { return await run(args); } catch (e) { return failure(e); } },
]));
