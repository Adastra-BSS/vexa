/**
 * The seam between the bot and the meeting: one MeetingClient per run, holding everything that
 * depends on HOW the bot is in the meeting - the join, the chat, the capture and the browser behind
 * them. The orchestrator, the leave rules, the recording sink and the lifecycle contract sit on the
 * other side and never learn which client they run on.
 *
 * The client is chosen by platform and, for Teams, by the deployment's join path
 * (BOT_TEAMS_JOIN_PATH). The path is the same for every Teams bot of a deployment: nothing in the
 * invocation can change it. A bot on `acs` whose join fails on the client itself goes on as a web client
 * (web-client-fallback.ts); every other client that fails ends the bot.
 */
import {
  nudgeTeamsPointer, openTeamsChatPane, refreshTeamsChatPane, sendGoogleMeetChatMessage, sendTeamsChatMessage,
} from '@vexa/join';
import { createAcsClient, type AcsParts } from './acs-client.js';
import type { RemoteAudioActivityTap } from './aloneness.js';
import { createSpeakController, launchBrowser, startCaptureBridge, startRecording, type BrowserSession, type SpeakController } from './capture-bridge.js';
import { resolveChatKeepalive, startChatKeepalive } from './chat-keepalive.js';
import { serializeSends, serialTasks } from './chat-commands.js';
import type { Invocation } from './config.js';
import { createBrowserJoinDriver } from './join-driver.js';
import { JOIN_NOT_BEFORE_ENV } from './join-hold.js';
import type { NoticeSendResult } from './join-notice.js';
import type { ParticipantPresence } from './participant-presence.js';
import { createLivePipeline, serr, type BotPipeline } from './pipeline.js';
import type { JoinDriver, MeetingChat, Pipeline, TeamsJoinPath, TelemetrySink } from './ports.js';
import type { BotRecordingSink } from './recording.js';
import type { SpeakerTimeline } from './speaker-timeline.js';
import { botEvent } from './telemetry.js';
import { withWebClientFallback } from './web-client-fallback.js';
import { startDesktop } from './desktop.js';
import { startVideoRecording, wantsVideoCapture } from './video-recording.js';

export const TEAMS_JOIN_PATH_ENV = 'BOT_TEAMS_JOIN_PATH';

/** The deployment's Teams join path; unset or blank is the web client. An unknown value throws: a
 *  bot that quietly took another path than the one configured could not be told from a correct one. */
export function resolveTeamsJoinPath(env: NodeJS.ProcessEnv): TeamsJoinPath {
  const value = (env[TEAMS_JOIN_PATH_ENV] ?? '').trim();
  if (!value) return 'web_client';
  if (value === 'web_client' || value === 'acs') return value;
  throw new Error(`${TEAMS_JOIN_PATH_ENV}=${JSON.stringify(value)} is not a Teams join path (web_client, acs)`);
}

/** Where a capture source delivers what it hears and sees. */
export interface CaptureSinks {
  /** Absent when the meeting is not recorded. */
  recording?: BotRecordingSink;
  speakerTimeline: SpeakerTimeline;
  presence: ParticipantPresence;
  remoteAudio: RemoteAudioActivityTap;
  /** Chat messages, for a client whose chat reader is part of its capture. A client that reads the
   *  chat on its own delivers through `MeetingChat.listen` and leaves this alone. */
  onChat?: (sender: string, text: string, sentAt?: string) => void;
}

export interface CaptureSource {
  /** Start capturing; called once, after admission. Never throws: a part that fails is reported and
   *  the bot stays in the meeting. */
  start(sinks: CaptureSinks): Promise<void>;
  /** Idempotent, and safe before start. */
  stop(): Promise<void>;
}

export interface MeetingClient {
  join: JoinDriver;
  chat: MeetingChat;
  capture: CaptureSource;
  /** Speaking into the meeting; absent on a client that cannot. */
  voice?: SpeakController;
  /** Billed time in the call so far, for a client whose join is billed by it. */
  seatSeconds?(): number | undefined;
  /** The Teams path this client is on, for a client that can change it. */
  joinPath?(): TeamsJoinPath;
  /** Release the browser. Never throws. */
  close(): Promise<void>;
}

/** The browser-side functions the web client is built from; tests replace them. */
export interface BrowserParts {
  launch: (inv: Invocation) => Promise<BrowserSession>;
  joinDriver: typeof createBrowserJoinDriver;
  captureBridge: typeof startCaptureBridge;
  recordingTap: typeof startRecording;
  speakController: typeof createSpeakController;
  sendTeamsChat: typeof sendTeamsChatMessage;
  openTeamsChat: typeof openTeamsChatPane;
  refreshTeamsChat: typeof refreshTeamsChatPane;
  nudgeTeams: typeof nudgeTeamsPointer;
  sendMeetChat: typeof sendGoogleMeetChatMessage;
}

const browserParts: BrowserParts = {
  launch: launchBrowser,
  joinDriver: createBrowserJoinDriver,
  captureBridge: startCaptureBridge,
  recordingTap: startRecording,
  speakController: createSpeakController,
  sendTeamsChat: sendTeamsChatMessage,
  openTeamsChat: openTeamsChatPane,
  refreshTeamsChat: refreshTeamsChatPane,
  nudgeTeams: nudgeTeamsPointer,
  sendMeetChat: sendGoogleMeetChatMessage,
};

export interface MeetingClientDeps {
  env: NodeJS.ProcessEnv;
  /** The lane engine the web client's capture feeds. */
  engine: BotPipeline;
  /** Whether someone will call `chat.listen`: the Teams web client then keeps the chat pane open
   *  between posts. */
  chatListening: boolean;
  /** The raw-signal tape, when it is recorded. */
  telemetry?: TelemetrySink;
  parts?: Partial<BrowserParts>;
  acsParts?: Partial<AcsParts>;
  /** Bring up the display and the sound server the web client's browser needs. */
  startDesktop?: () => Promise<void>;
}

/**
 * Build the client for this meeting. `path` counts for Teams only. Rejects when the browser cannot be
 * launched; the caller then runs on `unavailableMeetingClient`, so the bot still reports its end.
 */
export async function createMeetingClient(inv: Invocation, path: TeamsJoinPath, deps: MeetingClientDeps): Promise<MeetingClient> {
  if (inv.platform === 'teams' && path === 'acs') {
    return withWebClientFallback({
      acs: () => createAcsClient(inv, deps.env, deps.acsParts),
      webClient: async () => {
        await (deps.startDesktop ?? (() => startDesktop(deps.env)))();
        return createWebMeetingClient(inv, deps);
      },
      onFallback: (reason, stage) => botEvent('join_fallback', { meeting_id: inv.meeting_id, from: 'acs', to: 'web_client', stage, reason }),
    });
  }
  return createWebMeetingClient(inv, deps);
}

/** A client for a bot that cannot enter the meeting at all: the join fails with `reason`, and
 *  everything else does nothing, so the orchestrator still ends on a clean terminal `failed`. */
export function unavailableMeetingClient(reason: string): MeetingClient {
  return {
    join: {
      async join() { console.error(`[bot] no meeting client: ${reason}`); return { outcome: 'error', reason }; },
      onRemoval() { return () => { /* nothing is watched */ }; },
      async leave() { /* never joined */ },
      async withdraw() { /* nothing is pending */ },
    },
    chat: {
      async post() { return { ok: false, reason }; },
      async listen() { return { ok: false, reason }; },
      stop() { /* nothing runs */ },
    },
    capture: { async start() { /* never admitted */ }, async stop() { /* never started */ } },
    async close() { /* no browser */ },
  };
}

/** The meeting platform's own web page, driven in a browser: Teams, Google Meet, Zoom and Jitsi. */
async function createWebMeetingClient(inv: Invocation, deps: MeetingClientDeps): Promise<MeetingClient> {
  const parts: BrowserParts = { ...browserParts, ...deps.parts };
  const session = await parts.launch(inv);
  const { page } = session;
  return {
    // The join time rides the workload env, not invocation.v1 (that contract is sealed); the driver
    // holds the join until it, so an early bot enters the lobby just before the scheduled start.
    join: parts.joinDriver(page, inv, { joinNotBefore: deps.env[JOIN_NOT_BEFORE_ENV] }),
    chat: createWebChat(inv, page, parts, deps),
    capture: createWebCapture(inv, page, parts, deps),
    voice: parts.speakController(page, inv),
    async close() { await session.close().catch(() => { /* best-effort */ }); },
  };
}

function createWebChat(inv: Invocation, page: BrowserSession['page'], parts: BrowserParts, deps: MeetingClientDeps): MeetingChat {
  if (inv.platform === 'teams') return createTeamsWebChat(inv, page, parts, deps);
  const post = inv.platform === 'google_meet'
    ? serializeSends<NoticeSendResult>((text) => parts.sendMeetChat(page, text))
    : async (): Promise<NoticeSendResult> => ({ ok: false, reason: 'unsupported_platform' });
  return {
    post,
    async listen() { return { ok: false, reason: 'unsupported_platform' }; },
    stop() { /* nothing runs between posts */ },
  };
}

/**
 * The Teams page's chat pane. Its reader belongs to the capture bridge and delivers through
 * `CaptureSinks.onChat` from the start of the capture until its stop; `listen` therefore only opens
 * the pane the reader needs and keeps it receiving (chat-keepalive.ts). Posts and pane refreshes
 * share one queue, so they never interleave.
 */
function createTeamsWebChat(inv: Invocation, page: BrowserSession['page'], parts: BrowserParts, deps: MeetingClientDeps): MeetingChat {
  const run = serialTasks();
  const onReveal = (moved: boolean): void => botEvent('chat_pane_revealed', { meeting_id: inv.meeting_id, moved });
  let stopped = false;
  let stopKeepalive: (() => void) | undefined;
  return {
    post: serializeSends<NoticeSendResult>((text) => parts.sendTeamsChat(page, text, { keepOpen: deps.chatListening, onReveal }), run),
    async listen() {
      const opened = await parts.openTeamsChat(page, { onReveal });
      if (stopped) return opened;
      const mode = resolveChatKeepalive(deps.env);
      stopKeepalive = startChatKeepalive({
        mode,
        nudge: (step) => parts.nudgeTeams(page, step),
        refresh: () => run(() => parts.refreshTeamsChat(page, { onReveal })),
        onRefresh: (result, duration_ms) => {
          if (result.ok) botEvent('chat_refreshed', { meeting_id: inv.meeting_id, duration_ms });
          else botEvent('chat_refresh_failed', { meeting_id: inv.meeting_id, reason: result.reason, duration_ms, ...(result.detail ? { detail: result.detail } : {}) });
        },
      });
      if (mode.nudge || mode.refresh) botEvent('chat_keepalive', { meeting_id: inv.meeting_id, nudge: mode.nudge, refresh: mode.refresh });
      return opened;
    },
    stop() { stopped = true; stopKeepalive?.(); },
  };
}

/** The page-side capture, the recording tap and the lane engine as one source. It starts on the live
 *  meeting page, after admission: before that there is no page audio, and the navigation to the
 *  meeting would destroy whatever had been attached. */
function createWebCapture(inv: Invocation, page: BrowserSession['page'], parts: BrowserParts, deps: MeetingClientDeps): CaptureSource {
  const { engine, telemetry } = deps;
  let live: Pipeline | undefined;
  return {
    async start(sinks) {
      const { recording, speakerTimeline, presence, remoteAudio, onChat } = sinks;
      live = createLivePipeline({
        startCapture: () => parts.captureBridge(page, inv, engine, telemetry, onChat, remoteAudio, speakerTimeline, {
          listenTeamsChat: inv.platform === 'teams' && Boolean(onChat), presence,
        }),
        startRecording: recording
          ? () => parts.recordingTap(page, inv, recording, (tMs) => { speakerTimeline.markRecordingStart(tMs); presence.markRecordingStart(tMs); })
          : undefined,
        startVideo: wantsVideoCapture(inv)
          ? async () => startVideoRecording(inv, (m) => console.log(`[bot] ${m}`))
          : undefined,
        engine,
        onFault: (stage, e) => {
          console.error(`[bot] live-pipeline: ${stage} failed (non-fatal, bot stays seated): ${serr(e)}`);
        },
      });
      await live.start();
    },
    async stop() { await (live ?? engine).stop(); },
  };
}
