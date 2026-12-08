/**
 * @vexa/bot — the COMPOSITION ROOT (P7 worker entrypoint).
 *
 * The ONLY place wiring happens (Seemann): validate the invocation.v1 config from the env,
 * build the real adapters for every port, hand them to the pure orchestrator, run to a
 * terminal lifecycle.v1 state, and exit. The container boots here, works, emits, and dies.
 *
 * ┌─ INCREMENT 2a wired the LIVE redis/HTTP transports for the data/control plane:
 * │    • LifecycleSink  → HTTP POST to inv.meetingApiCallbackUrl (lifecycle.v1, retry/backoff)  ✅ LIVE
 * │    • TranscriptSink → redis stream + pub/sub (transcript.v1)                                ✅ LIVE
 * │    • ActsSource     → redis pub/sub on actsChannel(meetingId) (acts.v1)                     ✅ LIVE
 * ├─ INCREMENT 2b wires the browser join + capture + recording (THIS file):
 * │    • JoinDriver     → @vexa/join.joinMeeting over a @vexa/remote-browser page               ✅ WIRED (L4)
 * │    • Pipeline       → capture bridge → @vexa/{gmeet,mixed}-pipeline → @vexa/transcribe-whisper ✅ WIRED (L4 capture · L2/L3 lane)
 * │    • RecordingSink  → per-chunk upload to inv.recordingUploadUrl (master assembled server-side) ✅ WIRED (L4 upload · L3 sink)
 * │    • Speak          → acts.v1 `speak`/`speak_stop` → meeting-UI mic + VM TTS chain          ✅ WIRED (L4)
 * │    • JoinNotice     → BOT_JOIN_NOTICE posted once into the Teams or Meet chat after capture  WIRED (L2, L4 spike)
 * │    • ChatCommands   → attend help/leave/discard read from the Teams chat; discard aborts it all WIRED (L2)
 * └─ The browser/capture/recording-upload/speak legs are BROWSER- or VM-resident → L4-gated
 *    (proven by the O6 VM run, not unit tests). The lane + assembler cores are L2/L3-proven.
 *
 * Robustness: if the browser cannot be launched (e.g. no display in a non-VM context), the
 * composition root falls back to NO browser session and the orchestrator drives to a clean
 * terminal `failed` (join_failure) rather than crashing the root — same disposability as the
 * lazy redis connect.
 */
import { createClient } from 'redis';
import { loadInvocation, InvocationError, speakerStreamConfigFromEnv, type Invocation } from './config.js';
import type { Act, LifecycleEvent, TranscriptSegment } from './contracts.js';
import { createOrchestrator, type LeaveNoticeKind, resolveLeaveNoticeTexts } from './orchestrator.js';
import { createHttpLifecycleSink } from './adapters/lifecycle-http.js';
import { createRedisTranscriptSink, redisClientFrom } from './adapters/transcript-redis.js';
import { createRedisActsSource, redisActsClientFrom } from './adapters/acts-redis.js';
import { createBrowserJoinDriver } from './join-driver.js';
import { JOIN_NOT_BEFORE_ENV } from './join-hold.js';
import { createBotPipeline, createLivePipeline, createTranscribe, serr, type BotPipeline } from './pipeline.js';
import { createBotRecordingSink } from './recording.js';
import { createCaptureSignalRecorder, startBotLogSidecar, wrapTranscribeWithTap, wrapTranscriptWithSnapshot, type CaptureSignalRecorder } from './telemetry.js';
import { uploadSignalTapes } from './signal-upload.js';
import { createSttFaultReporter } from './stt-faults.js';
import { createParticipantPresence } from './participant-presence.js';
import { startVideoRecording, wantsVideoCapture } from './video-recording.js';
import { createSpeakerTimeline } from './speaker-timeline.js';
import { launchDesktopTeams, usesDesktopTeams } from './desktop-teams.js';
import { launchBrowser, makeRemoteAudioEnergyTap, recordingKey, recordingTimesliceMs, setPageMixMuted, startCaptureBridge, startRecording, createSpeakController, type BrowserSession, type SpeakController } from './capture-bridge.js';
import { audioSourceFrom, startMeetingAudio } from './audio-source.js';
import { chromiumPlayingIntoRecordSink, spawnSinkFfmpeg, startSinkCapture } from './sink-capture.js';
import {
  createRemoteAudioActivityTap, createSilenceAlonenessSource, resolveAloneSilenceWindowMs, resolveEmptyRoomWindowMs,
  resolveNobodyJoinedWindowMs,
} from './aloneness.js';
import { installSignalHandlers } from './signals.js';
import { createJoinNotice, resolveJoinNotice, type JoinNotice, type NoticeSendResult } from './join-notice.js';
import { createChatCommands, resolveChatCommandTexts, serialTasks, serializeSends, type ChatCommands } from './chat-commands.js';
import { resolveChatKeepalive, startChatKeepalive } from './chat-keepalive.js';
import { botEvent } from './telemetry.js';
import { nudgeTeamsPointer, openTeamsChatPane, refreshTeamsChatPane, sendGoogleMeetChatMessage, sendTeamsChatMessage } from '@vexa/join';
import type {
  JoinDriver,
  Pipeline,
  LifecycleSink,
  TranscriptSink,
  ActsSource,
  RecordingSink,
  RemovalKind,
} from './ports.js';
import { createCallLostWatch, resolveCallLostWindowMs, startCallLostMonitor } from './call-lost.js';

/** A console-only lifecycle sink — used for self-host (no `meetingApiCallbackUrl`) and as the
 *  pre-config fallback. The live HTTP sink (createHttpLifecycleSink) replaces it when a
 *  callback URL is configured. */
function consoleLifecycleSink(): LifecycleSink {
  return { async emit(e: LifecycleEvent) { console.log(`[bot] lifecycle.v1 ${e.status}${e.completion_reason ? ` (${e.completion_reason})` : ''}${e.failure_stage ? ` @${e.failure_stage}` : ''}`); } };
}

/** A no-op JoinDriver used ONLY when the browser fails to launch — it reports a join failure so
 *  the orchestrator drives to a clean terminal `failed`(join_failure) instead of the root crashing. */
function noBrowserJoinDriver(reason: string): JoinDriver {
  return {
    async join() { console.error(`[bot] no browser session: ${reason}`); return { outcome: 'error', reason: `no browser session: ${reason}` }; },
    onRemoval() { return () => { /* */ }; },
    async leave() { /* */ },
    async withdraw() { /* no browser — nothing to withdraw */ },
  };
}

/** An offline Pipeline used when there is no browser to capture from (browser-launch failure):
 *  it satisfies the port so the orchestrator can teardown cleanly; it never captures. */
function noBrowserPipeline(): Pipeline {
  return { async start() { /* */ }, async stop() { /* */ } };
}

/** The meeting id that keys the redis transcript/acts channels (0.11 control-plane convention:
 *  the numeric `meeting_id`). Falls back to the platform native id / connection id when the
 *  numeric id is absent (e.g. self-host paths), so the channels are always well-formed. */
function meetingChannelId(inv: Invocation): string | number {
  return inv.meeting_id ?? inv.nativeMeetingId ?? inv.connectionId ?? 'session';
}

/**
 * Derive the hard active-phase cap (ms) from invocation.v1 `automaticLeave`.
 *
 *  `orchestrator.run({ maxActiveMs })` is a HARD ceiling on the active phase that resolves to
 *  `completed(max_bot_time_exceeded)` — a backstop so a bot can never live forever (the granular
 *  silence timeout that maps to left_alone is driven by the injected AlonenessSource). This is a
 *  backstop (default 12h, override with BOT_MAX_ACTIVE_MS in ms). We floor it at the largest
 *  configured lifecycle timeout + 60s so it cannot undercut a more specific lifecycle verdict. */
const DEFAULT_MAX_ACTIVE_MS = 12 * 60 * 60 * 1000; // 12 hours
function deriveMaxActiveMs(inv: Invocation, everyoneLeftMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const al = inv.automaticLeave ?? {};
  const noOneJoined = al.noOneJoinedTimeout ?? 600_000;
  const waitingRoom = al.waitingRoomTimeout ?? 300_000;
  const MARGIN_MS = 60_000; // give the granular timeouts room to fire first
  const floor = Math.max(everyoneLeftMs, noOneJoined, waitingRoom) + MARGIN_MS;
  const override = Number(env.BOT_MAX_ACTIVE_MS);
  const cap = Number.isFinite(override) && override > 0 ? override : DEFAULT_MAX_ACTIVE_MS;
  return Math.max(cap, floor);
}

/**
 * Tee an ActsSource so EVERY act reaches both the orchestrator (its single `handle`, which owns
 * `leave`) AND the bot's voice handler (speak / speak_stop), from ONE underlying subscription.
 * The orchestrator stays the pure core (it never imports the SpeakController); the voice path is
 * wired here at the composition root. The orchestrator's `subscribe(handler)` registers its
 * handler; we fan the live source's messages to it plus `voice`.
 */
function teeActs(source: ActsSource, voice: (act: Act) => void | Promise<void>): ActsSource {
  return {
    subscribe(handler) {
      return source.subscribe((act) => {
        void Promise.resolve(handler(act)).catch((e) => console.error(`[bot] acts: orchestrator handler rejected: ${String(e)}`));
        void Promise.resolve(voice(act)).catch((e) => console.error(`[bot] acts: voice handler rejected: ${String(e)}`));
      });
    },
  };
}

/** The bot's voice-act handler: route acts.v1 speak / speak_stop to the SpeakController. The
 *  other voice acts (chat/screen/avatar) are out of this increment's scope. */
function voiceHandler(speak: SpeakController): (act: Act) => Promise<void> {
  return async (act) => {
    if (act.action === 'speak') await speak.speak(act.text, act.voice);
    else if (act.action === 'speak_stop') await speak.stop();
  };
}

/**
 * The bot's use of the meeting chat: the join notice (BOT_JOIN_NOTICE) and the chat commands
 * (BOT_CHAT_HELP and the two replies; an empty help text turns them off). Both write through one
 * serialized sender, so a reply never interleaves with the notice.
 *
 * Returns the hook the orchestrator runs once capture is up - post the notice, then, when the
 * commands are on, make sure the pane stays open for their reader and keep it receiving
 * (chat-keepalive.ts, BOT_CHAT_KEEPALIVE) - the commands themselves, and the stop for the keepalive.
 * The notice goes out on Teams and Google Meet. Any other platform has no chat sender, so a notice
 * configured there is reported as `join_notice_failed(unsupported_platform)` rather than skipped
 * silently. The commands are Teams only: Meet has no chat reader yet.
 */
function meetingChatFor(
  inv: Invocation,
  env: NodeJS.ProcessEnv,
  page: BrowserSession['page'],
  controls: { leave: () => void; discard: () => void },
): { afterAdmission?: JoinNotice; commands?: ChatCommands; stop?: () => void; leaveNotice: (kind: LeaveNoticeKind) => Promise<void> } {
  const teams = inv.platform === 'teams';
  const texts = resolveChatCommandTexts(env);
  const listening = teams && Boolean(texts.help);
  const run = serialTasks();
  const onChatReveal = (moved: boolean) => botEvent('chat_pane_revealed', { meeting_id: inv.meeting_id, moved });
  const post = teams
    ? (text: string) => sendTeamsChatMessage(page, text, { keepOpen: listening, onReveal: onChatReveal })
    : inv.platform === 'google_meet'
      ? (text: string) => sendGoogleMeetChatMessage(page, text)
      : async () => ({ ok: false as const, reason: 'unsupported_platform' });
  const send = serializeSends<NoticeSendResult>(post, run);
  const notice = createJoinNotice({ text: resolveJoinNotice(env), meetingId: inv.meeting_id, send });
  const commands = listening
    ? createChatCommands({ texts, botName: inv.botName, send, onLeave: controls.leave, onDiscard: controls.discard, meetingId: inv.meeting_id })
    : undefined;
  // The leave notice: says why the bot is leaving on its own. Teams only, like every other chat send.
  const leaveTexts = resolveLeaveNoticeTexts(env);
  const leaveNotice = async (kind: LeaveNoticeKind): Promise<void> => {
    if (!teams) {
      botEvent('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: 'unsupported_platform' });
      return;
    }
    const result = await send(leaveTexts[kind]);
    if (result.ok) botEvent('leave_notice_posted', { meeting_id: inv.meeting_id, kind });
    else botEvent('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
  };
  if (!notice && !commands) return { leaveNotice };
  let stopKeepalive: (() => void) | undefined;
  let ended = false;
  const afterAdmission: JoinNotice = {
    async post() {
      if (notice) await notice.post();
      if (!commands) return;
      // Already open after the notice; opened here when there is no notice, or the notice failed.
      const opened = await openTeamsChatPane(page, { onReveal: onChatReveal });
      if (opened.ok) botEvent('chat_listening', { meeting_id: inv.meeting_id });
      else botEvent('chat_listen_failed', { meeting_id: inv.meeting_id, reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}) });
      if (ended) return;
      const mode = resolveChatKeepalive(env);
      stopKeepalive = startChatKeepalive({
        mode,
        nudge: (step) => nudgeTeamsPointer(page, step),
        refresh: () => run(() => refreshTeamsChatPane(page, { onReveal: onChatReveal })),
        onRefresh: (result, duration_ms) => {
          if (result.ok) botEvent('chat_refreshed', { meeting_id: inv.meeting_id, duration_ms });
          else botEvent('chat_refresh_failed', { meeting_id: inv.meeting_id, reason: result.reason, duration_ms, ...(result.detail ? { detail: result.detail } : {}) });
        },
      });
      if (mode.nudge || mode.refresh) botEvent('chat_keepalive', { meeting_id: inv.meeting_id, nudge: mode.nudge, refresh: mode.refresh });
    },
  };
  const stop = () => { ended = true; stopKeepalive?.(); };
  return { afterAdmission, commands, stop, leaveNotice };
}


/**
 * Probe the SECONDARY control-plane channel (redis) for the reachability gate (#530). A fresh,
 * short-lived connection with a bounded connect timeout and NO reconnection — a single yes/no on
 * whether redis answers a PING. Never throws: any fault resolves to `false` (unreachable). Uses a
 * throwaway client (not the lazy transcript/acts clients) so the probe can't disturb their state.
 */
async function pingRedis(redisUrl: string, timeoutMs = 3000): Promise<boolean> {
  const client = createClient({ url: redisUrl, socket: { connectTimeout: timeoutMs, reconnectStrategy: false } });
  client.on('error', () => { /* swallow — the probe's verdict is the return value, not a throw */ });
  try {
    await client.connect();
    const pong = await client.ping();
    return pong === 'PONG';
  } catch {
    return false;
  } finally {
    await client.disconnect().catch(() => { /* best-effort */ });
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // ── validate config (P14: fail fast) ──
  let inv: Invocation;
  try {
    inv = loadInvocation(env);
  } catch (e) {
    if (e instanceof InvocationError) {
      // No valid connection_id to attribute the failure to → emit a best-effort terminal
      // event and exit non-zero. We have no validated callbackUrl yet, so this goes to the
      // console sink. (The live HTTP sink would POST validation_error once a URL is known.)
      console.error(`[bot] FATAL ${e.message}`);
      consoleLifecycleSink().emit({ connection_id: env.VEXA_CONNECTION_ID ?? '', status: 'failed', failure_stage: 'requested', completion_reason: 'validation_error', reason: e.message, exit_code: 1 }).catch(() => {});
      return 1;
    }
    throw e;
  }

  // ── build the LIVE transports → the pure orchestrator ──
  const meetingId = meetingChannelId(inv);

  // lifecycle.v1: HTTP POST to meeting-api when a callback URL is configured; console-only for
  // self-host (no callback). The HTTP sink retries/backs off and never throws out of emit.
  const lifecycle: LifecycleSink = inv.meetingApiCallbackUrl
    ? createHttpLifecycleSink({ callbackUrl: inv.meetingApiCallbackUrl, internalSecret: inv.internalSecret })
    : consoleLifecycleSink();

  // transcript.v1 + acts.v1: redis. Connect LAZILY — constructing the clients does NOT dial
  // redis, so an unreachable broker doesn't crash the composition root; the first publish/
  // subscribe surfaces the error and the orchestrator drives to a clean terminal `failed`.
  const transcriptClient = redisClientFrom(inv.redisUrl);
  const actsClient = redisActsClientFrom(inv.redisUrl);
  const liveTranscript: TranscriptSink = createRedisTranscriptSink({
    client: transcriptClient,
    meetingId,
    nativeMeetingId: inv.nativeMeetingId,
    // Teams is the current blast radius. Its CSRC lanes need the same complete per-speaker pending
    // snapshot the Dashboard already consumes for GMeet-style live rendering. Leave every sibling
    // platform on the existing wire until this is proven on STAGE and deliberately imported back.
    liveEnvelope: inv.platform === 'teams' ? 'speaker-snapshot' : 'segment',
  });
  const liveActs = createRedisActsSource({ client: actsClient, meetingId });

  // ── 2b: launch the browser + wire join / capture / recording / speak (L4-gated). ──
  // Browser-launch failure must NOT crash the root: fall back to the no-browser drivers so the
  // orchestrator still emits a clean terminal failed(join_failure).
  let session: BrowserSession | null = null;
  let join: JoinDriver;
  let pipeline: Pipeline;
  let botPipeline: BotPipeline | null = null;
  let acts: ActsSource = liveActs;
  let notice: JoinNotice | undefined;
  let commands: ChatCommands | undefined;
  let stopChat: (() => void) | undefined;
  let leaveNotice: ((kind: LeaveNoticeKind) => Promise<void>) | undefined;
  const recording = inv.recordingEnabled ? createBotRecordingSink({ inv, log: (m) => console.log(`[bot] ${m}`) }) : undefined;
  // O-TEL-1: persist the raw captured-signal.v1 stream for offline replay. Off ⇒ the tap is a
  // single undefined-check and the capture path is byte-for-byte unchanged. VEXA_CAPTURE_SIGNAL=1
  // enables it without a control plane (the local hot-loop path).
  const signalRecorder: CaptureSignalRecorder | null =
    (inv.captureSignalEnabled ?? env.VEXA_CAPTURE_SIGNAL === '1')
      ? createCaptureSignalRecorder(inv)
      : null;
  if (signalRecorder) console.log(`[bot] capture-signal recording → ${signalRecorder.path}`);
  // The bot's own commentary, teed beside the tape. Started HERE — before the browser launches —
  // because the lines that explain a failed join are the ones emitted before anything else exists.
  const botLog = signalRecorder ? startBotLogSidecar(signalRecorder.botlogPath) : null;
  // The transcript a VIEWER is left with, folded live and written once at teardown. Every consumer
  // performs this fold (upsert by segment id, delete on retract) and nobody stored the result, so
  // "what did this meeting actually say?" could only be answered by re-running it against a redis
  // that no longer exists by then.
  const snapshot = signalRecorder ? wrapTranscriptWithSnapshot<TranscriptSegment, TranscriptSink>(liveTranscript, signalRecorder.transcriptPath) : null;
  const transcript: TranscriptSink = snapshot ?? liveTranscript;
  // Counts STT failures across the meeting so the terminal lifecycle event can carry WHY a
  // transcript is short or empty, instead of leaving it indistinguishable from a silent room.
  const sttFaults = createSttFaultReporter();
  // Who spoke when, carried out on the terminal event for the post-call transcription to name its
  // diarized voices from. Only a recorded meeting has an origin to place it in.
  const speakerTimeline = createSpeakerTimeline();
  // Who was in the room, silent participants included, for the consumer's attendance list.
  const presence = createParticipantPresence();
  const speakerStreamConfig = speakerStreamConfigFromEnv(env);
  const remoteAudioActivity = createRemoteAudioActivityTap();
  const aloneSilenceWindowMs = resolveAloneSilenceWindowMs(inv.automaticLeave?.everyoneLeftTimeout, env);
  const emptyRoomWindowMs = resolveEmptyRoomWindowMs(env);
  const nobodyJoinedWindowMs = resolveNobodyJoinedWindowMs(env);
  const aloneness = createSilenceAlonenessSource({
    activity: remoteAudioActivity, windowMs: aloneSilenceWindowMs, emptyRoomMs: emptyRoomWindowMs, nobodyJoinedMs: nobodyJoinedWindowMs,
  });
  console.log(`[bot] aloneness: quiet_ms=${aloneSilenceWindowMs} empty_room_ms=${emptyRoomWindowMs} nobody_joined_ms=${nobodyJoinedWindowMs}`);
  if (speakerStreamConfig) console.log(`[bot] speaker-stream tuning enabled: ${JSON.stringify(speakerStreamConfig)}`);

  // BOT_TEAMS_CLIENT=desktop: a Teams bot joins through the pinned Teams desktop app instead of
  // its own Chromium (desktop-teams.ts). Its page is driven the same way; only its audio differs.
  const teamsDesktop = usesDesktopTeams(inv, env);
  try {
    let openMeeting: ((page: BrowserSession['page']) => Promise<void>) | undefined;
    if (teamsDesktop) {
      const desktop = await launchDesktopTeams(inv, env);
      session = desktop;
      openMeeting = desktop.openMeeting;
    } else {
      session = await launchBrowser(inv);                                 // L4 (O6/VM)
    }
    // VEXA_JOIN_NOT_BEFORE rides the workload spec env (NOT invocation.v1 — the contract is
    // sealed); when set, the driver holds the join flow until it so a spawned-early bot enters
    // the lobby just before the scheduled start (jana #40).
    join = createBrowserJoinDriver(session.page, inv, {
      joinNotBefore: process.env[JOIN_NOT_BEFORE_ENV],
      openMeeting,
    });
    botPipeline = createBotPipeline(inv, transcript, {
      // When recording, tee every STT round-trip to <session>.stt.jsonl (the capture/STT/assembly bisect).
      transcribe: signalRecorder ? wrapTranscribeWithTap(createTranscribe(inv), signalRecorder.path) : undefined,
      config: speakerStreamConfig,
      teamsDesktop,
      // Every STT fault is counted and carried out on the terminal lifecycle event (see
      // sttFaults). Logging it here as well keeps the raw line for anyone tailing the container.
      onError: (e) => { sttFaults.record(e); console.error(`[bot] pipeline fault: ${String(e)}`); },
      // The lane's own observations — today, WHICH TURN SPINE it is running on and why that
      // changed. A transcript carries no trace of that, so without this line a stored fixture
      // cannot say whether it is scoring the transport anchor or the fallback that replaced it.
      onObservation: (source, obs, tMs) => {
        try {
          signalRecorder?.sink.captureObservation?.({
            type: 'observation', t: tMs ?? Date.now(), source, lane: 'mixed', observation: obs,
          });
        } catch { /* an observation must never disturb the meeting */ }
      },
    });
    // Defer the page-side capture start to pipeline.start(): the orchestrator calls it AFTER
    // admission (orchestrator.ts:125), on the LIVE meeting page — where addInitScript has injected
    // window.VexaBrowserUtils and the participant <audio> elements exist. Starting it at launch ran
    // the page.evaluate on the BLANK pre-navigation page (no VexaBrowserUtils, no audio), and the
    // subsequent goto to the meeting URL destroyed that context — so capture never attached. (L4.)
    const sess = session, bp = botPipeline, rec = recording;
    // The desktop client plays the meeting from its native media engine: the sink is the only
    // place it can be heard.
    const audioSource = teamsDesktop ? 'sink' : audioSourceFrom(env);
    const markRecordingStart = (tMs: number): void => { speakerTimeline.markRecordingStart(tMs); presence.markRecordingStart(tMs); };
    // In-meeting chat (jitsi lane) → a transcript.v1 `chat` segment: the sender is the
    // speaker, the wall clock is the timing (epoch seconds, like the audio lanes), and
    // `completed` is immediate — a chat line has no draft phase.
    let chatSeq = 0;
    const publishChat = (sender: string, text: string): void => {
      const nowMs = Date.now();
      void transcript.publish({
        segment_id: `${inv.connectionId ?? 'session'}:chat:${nowMs}:${chatSeq++}`,
        speaker: sender,
        speaker_key: `chat:${sender}`,
        text,
        start: nowMs / 1000,
        end: nowMs / 1000,
        completed: true,
        source: 'chat',
        absolute_start_time: new Date(nowMs).toISOString(),
        absolute_end_time: new Date(nowMs).toISOString(),
      }).catch((e) => console.error(`[bot] chat publish rejected: ${String(e)}`));
    };
    // The meeting chat: the join notice, and the chat commands' leave/discard back into the
    // orchestrator (built below; these only run once the meeting is active).
    const chat = meetingChatFor(inv, env, sess.page, {
      leave: () => orchestrator.stop('stopped'),
      discard: () => orchestrator.discard('command'),
    });
    notice = chat.afterAdmission;
    commands = chat.commands;
    stopChat = chat.stop;
    leaveNotice = chat.leaveNotice;
    // Teams chat feeds the commands and nothing else - never the transcript. Jitsi chat is still
    // published as transcript `chat` segments.
    const onChat = inv.platform === 'teams'
      ? (sender: string, text: string, sentAt?: string): void => { void commands?.handle({ sender, text, sentAt }); }
      : publishChat;
    // #593: a post-admission subsystem failure must NEVER self-evict. createLivePipeline wraps the
    // page-side capture + recording attach + the engine start so pipeline.start() ALWAYS RESOLVES;
    // each failure surfaces LOUD via onFault (console with a full-fidelity serr(e)) instead of
    // throwing into the orchestrator's leave-on-fail backstop (which would hang the bot up).
    pipeline = createLivePipeline({
      startCapture: () => startCaptureBridge(sess.page, inv, bp, signalRecorder?.sink, onChat, remoteAudioActivity, speakerTimeline, { listenTeamsChat: Boolean(commands), presence }),   // on the live meeting page
      startRecording: rec || audioSource === 'sink' ? () => startMeetingAudio(audioSource, {
        platform: inv.platform,
        startSink: (h) => startSinkCapture({
          spawn: () => spawnSinkFfmpeg(), timesliceMs: recordingTimesliceMs(), chromiumPlaying: chromiumPlayingIntoRecordSink,
          onChunk: h.onChunk, onPcm: h.onPcm, onStarted: h.onStarted, onRestart: h.onRestart, onFailed: h.onFailed,
        }),
        startPageRecording: rec ? () => startRecording(sess.page, inv, rec, markRecordingStart) : async () => async () => { /* not recorded */ },
        setPageMixMuted: (muted) => setPageMixMuted(sess.page, muted),
        recordChunk: (seq, isFinal, format, bytes) => rec?.chunk(recordingKey(inv), seq, isFinal, format, bytes),
        onRecordingStarted: markRecordingStart,
        observeRemoteAudio: makeRemoteAudioEnergyTap(remoteAudioActivity),
        feedMixedAudio: (pcm, tMs) => bp.feedMixedAudio(pcm, tMs),
        remoteAudioReady: () => remoteAudioActivity.ready(),
        log: (m) => console.log(`[bot] ${m}`),
      }) : undefined,          // recording.v1 from the page (MediaRecorder) or the PulseAudio sink
      startVideo: wantsVideoCapture(inv, env, { teamsDesktop })                                                    // ffmpeg x11grab → recording.v1
        ? async () => startVideoRecording(inv, (m) => console.log(`[bot] ${m}`))
        : undefined,
      engine: bp,
      onFault: (stage, e) => {
        console.error(`[bot] live-pipeline: ${stage} failed (non-fatal, bot stays seated): ${serr(e)}`);
      },
    });
    // Voice: tee acts so `speak`/`speak_stop` reach the SpeakController (gated on voiceAgentEnabled).
    const speak = createSpeakController(session.page, inv);
    acts = teeActs(liveActs, voiceHandler(speak));
  } catch (e) {
    console.error(`[bot] browser launch/capture wiring failed — falling back to clean terminal failed: ${String(e)}`);
    join = noBrowserJoinDriver(String(e));
    pipeline = noBrowserPipeline();
    acts = liveActs;
  }

  // Reachability gate (#530): only meaningful under a control plane (a callback URL is set). When
  // present, the orchestrator makes the first `joining` emit load-bearing and, if the callback is
  // unreachable, probes redis before refusing to join. Self-host (no callback) has no gate.
  const reachability = inv.meetingApiCallbackUrl
    ? { probeSecondary: () => pingRedis(inv.redisUrl) }
    : undefined;

  // INATTE-17: a Teams call that drops under the bot shows no ending text, so the removal monitor
  // stays silent. The dead-call watch ends it as a removal (`connection_lost`) once the hangup
  // button, the roster and remote audio all agree for the window.
  const removalListeners = new Set<(kind?: RemovalKind) => void>();
  const callLostWindowMs = resolveCallLostWindowMs(env);
  let stopCallLost: (() => void) | undefined;
  const joinWithCallLost: JoinDriver = {
    ...join,
    onRemoval(cb) {
      removalListeners.add(cb);
      const stop = join.onRemoval(cb);
      return () => { removalListeners.delete(cb); stop(); };
    },
  };
  if (callLostWindowMs > 0 && join.probeCall) {
    const watch = createCallLostWatch({
      windowMs: callLostWindowMs,
      onLost: () => {
        console.log(`[bot] call lost: no hangup button, empty roster and no remote audio for ${callLostWindowMs} ms`);
        stopCallLost?.();
        for (const cb of removalListeners) cb('connection_lost');
      },
    });
    stopCallLost = startCallLostMonitor({
      watch,
      intervalMs: 1_000,
      sample: async () => {
        const probe = await join.probeCall!();
        if (!probe) return null;
        const snap = remoteAudioActivity.snapshot();
        return {
          nowMs: Date.now(),
          hangupVisible: probe.hangupVisible,
          pageClosed: probe.pageClosed,
          roomEmpty: snap.roomEmpty === true,
          lastRemoteAudioAt: snap.lastHeardAt,
        };
      },
    });
    console.log(`[bot] call-lost watch: window_ms=${callLostWindowMs}`);
  }

  const orchestrator = createOrchestrator(inv, {
    lifecycle,
    join: joinWithCallLost,
    pipeline,
    acts,
    aloneness,
    recording: recording as RecordingSink | undefined,
    reachability,
    notice,
    leaveNotice,
    degraded: () => {
      const faults = sttFaults.report();
      const timeline = speakerTimeline.snapshot();
      const attendance = presence.snapshot();
      const aloneRule = aloneness.firedRule();
      return faults || timeline.speaker_events || attendance.participants || aloneRule
        ? { ...(faults ?? {}), ...timeline, ...attendance, ...(aloneRule ? { alone_rule: aloneRule } : {}) }
        : undefined;
    },
  });

  // Disposability (P7): a termination signal ends the active phase gracefully (leave → flush →
  // terminal callback → exit 0) so the container never hangs after `active` — BOUNDED by the
  // force-exit watchdog in signals.ts (<25s, inside the runtime's SIGTERM→SIGKILL stop grace) so
  // a wedged teardown can never ride a `docker stop` all the way to a silent 137 (the incident's
  // exit code on BOTH orphaned bots). Wire before run(); release the listeners after.
  const releaseSignals = installSignalHandlers({ stop: (reason) => orchestrator.stop(reason) });
  try {
    const result = await orchestrator.run({ maxActiveMs: deriveMaxActiveMs(inv, aloneSilenceWindowMs, env) });
    return result.exitCode;
  } finally {
    releaseSignals();
    // Tear down the pipeline (capture bridge + recording + engine) + browser (best-effort — a
    // teardown failure must not change the exit code). The orchestrator already stopped the pipeline
    // on a normal end; createLivePipeline.stop() is idempotent, and this also covers an early-exit
    // path that skipped the orchestrator's teardown. (#593)
    stopChat?.();
    await pipeline.stop().catch(() => { /* best-effort */ });
    await signalRecorder?.close().catch(() => { /* best-effort */ });
    // The two teardown sidecars, written BEFORE the upload reads the directory. Both are
    // best-effort by construction: a diagnostic that can change how a meeting ended is worse than
    // no diagnostic. The log tap is released first so the snapshot's own line lands in the file.
    // A discarded meeting leaves nothing behind - not its transcript snapshot, not its tapes.
    const discarded = orchestrator.isDiscarded();
    if (!discarded) await snapshot?.writeSnapshot().catch(() => { /* best-effort */ });
    botLog?.stop();
    // O-TEL-1: ship the tape AFTER close() (the file is flushed and finalized there) and BEFORE the
    // process exits, because the container's disk dies with it. Best-effort by construction —
    // uploadSignalTapes never throws and never rejects, so nothing here can revise the exit code the
    // orchestrator already returned. Runs inside the 30s SIGTERM grace: one attempt, streamed, with
    // its own timeout, so a slow object store cannot ride the grace all the way to a SIGKILL.
    if (!discarded) await uploadSignalTapes(signalRecorder, { inv });
    if (session) await session.close().catch(() => { /* best-effort */ });
    // Quit the redis connections on teardown (best-effort — a quit failure must not change the
    // exit code; they may never have connected if redis was unreachable).
    await transcriptClient.quit().catch(() => { /* best-effort */ });
    await actsClient.quit().catch(() => { /* best-effort */ });
  }
}

// Worker entrypoint: boot, work, emit, die (P7).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(1); });
}
