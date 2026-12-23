/**
 * The bot's use of the meeting chat: the join notice (BOT_JOIN_NOTICE), the chat commands
 * (BOT_CHAT_HELP and the two replies; an empty help text turns them off) and the leave notice.
 * All of them write through one serialized sender, so a reply never interleaves with the notice.
 *
 * Teams and Google Meet have a chat sender and a chat reader, so both post and both hear the
 * commands. They differ in what listening takes:
 *
 *   Teams  messages are in the DOM only while the chat pane is open, so the pane is kept open, and
 *          a long-seated guest page stops being sent messages, so the keepalive nudges the pointer
 *          and reopens the pane (chat-keepalive.ts, BOT_CHAT_KEEPALIVE).
 *   Meet   messages are in the DOM once the panel has been opened, and stay there with it closed.
 *          The panel is opened once, then the reader is started, then the notice is posted, in
 *          that order: what the panel shows on its first opening (a pinned message, a continuous
 *          chat's history) is older than the bot's stay, and a reader already running would take
 *          it for new commands. When the panel cannot be opened the notice gets its chance to
 *          open it and the reader starts after that; when neither opens it there is no reader.
 *          Each later post opens and closes the panel. Only the pointer nudge runs: there is no
 *          pane to reopen.
 *
 * Any other platform has no chat sender, so a notice configured there is reported as failed with
 * `unsupported_platform` rather than skipped silently, and nobody's chat is read.
 */
import { loadGoogleMeetChat, type GoogleMeetDialogReport, nudgeTeamsPointer, openTeamsChatPane, refreshTeamsChatPane, sendGoogleMeetChatMessage, sendTeamsChatMessage } from '@vexa/join';
import type { BrowserSession } from './capture-bridge.js';
import { createChatCommands, resolveChatCommandTexts, serialTasks, serializeSends, type ChatCommands } from './chat-commands.js';
import { resolveChatKeepalive, startChatKeepalive, type ChatKeepaliveOptions, type ChatRefreshResult } from './chat-keepalive.js';
import type { Invocation } from './config.js';
import { createJoinNotice, resolveJoinNotice, type JoinNotice, type NoticeSendResult } from './join-notice.js';
import { startMeetChatReader } from './meet-chat-reader.js';
import { resolveLeaveNoticeTexts, type LeaveNoticeKind } from './orchestrator.js';
import { botEvent } from './telemetry.js';

type ChatPage = BrowserSession['page'];
type PaneResult = { ok: true } | { ok: false; reason: string; detail?: string };

/** The page drivers the chat runs on (@vexa/join), injectable so the wiring is tested offline. */
export interface MeetingChatDriver {
  sendTeams(page: ChatPage, text: string, options?: { keepOpen?: boolean; onReveal?: (moved: boolean) => void }): Promise<NoticeSendResult>;
  sendMeet(page: ChatPage, text: string, options?: { onDialog?: (dialog: GoogleMeetDialogReport) => void }): Promise<NoticeSendResult>;
  openTeamsPane(page: ChatPage, options?: { onReveal?: (moved: boolean) => void }): Promise<PaneResult>;
  loadMeetChat(page: ChatPage, options?: { onDialog?: (dialog: GoogleMeetDialogReport) => void }): Promise<PaneResult>;
  /** Start the Meet chat reader on the page; false when the page cannot host one. */
  startMeetReader(page: ChatPage): Promise<boolean>;
  refreshTeamsPane(page: ChatPage, options?: { onReveal?: (moved: boolean) => void }): Promise<ChatRefreshResult>;
  nudgePointer(page: ChatPage, step: number): Promise<unknown>;
}

const joinDriver: MeetingChatDriver = {
  sendTeams: (page, text, options) => sendTeamsChatMessage(page, text, options),
  sendMeet: (page, text, options) => sendGoogleMeetChatMessage(page, text, options),
  openTeamsPane: (page, options) => openTeamsChatPane(page, options),
  loadMeetChat: (page, options) => loadGoogleMeetChat(page, options),
  startMeetReader: (page) => startMeetChatReader(page),
  refreshTeamsPane: (page, options) => refreshTeamsChatPane(page, options),
  nudgePointer: (page, step) => nudgeTeamsPointer(page, step),
};

export interface MeetingChatOptions {
  driver?: MeetingChatDriver;
  emit?: (event: string, fields?: Record<string, unknown>) => void;
  startKeepalive?: (options: ChatKeepaliveOptions) => () => void;
}

export interface MeetingChat {
  /** The hook the orchestrator runs once capture is up: post the notice, then start listening. */
  afterAdmission?: JoinNotice;
  commands?: ChatCommands;
  /** Ends the keepalive. */
  stop?: () => void;
  leaveNotice: (kind: LeaveNoticeKind) => Promise<void>;
}

/** Whether the platform's chat is read for the bot's commands - and so never for the transcript. */
export function hearsChatCommands(platform: string): boolean {
  return platform === 'teams' || platform === 'google_meet';
}

export function meetingChatFor(
  inv: Invocation,
  env: NodeJS.ProcessEnv,
  page: ChatPage,
  controls: { leave: () => void; discard: () => void },
  options: MeetingChatOptions = {},
): MeetingChat {
  const { driver = joinDriver, emit = botEvent, startKeepalive = startChatKeepalive } = options;
  const teams = inv.platform === 'teams';
  const meet = inv.platform === 'google_meet';
  const texts = resolveChatCommandTexts(env);
  const listening = hearsChatCommands(inv.platform) && Boolean(texts.help);
  const run = serialTasks();
  const onChatReveal = (moved: boolean) => emit('chat_pane_revealed', { meeting_id: inv.meeting_id, moved });
  // A dialog Meet had open over the call when the bot went to post: what closed it, or that it
  // stayed. Button labels and a length only - the dialog's text can name a participant.
  const onDialog = (dialog: GoogleMeetDialogReport) => emit('chat_dialog', { meeting_id: inv.meeting_id, ...dialog });
  const post = teams
    ? (text: string) => driver.sendTeams(page, text, { keepOpen: listening, onReveal: onChatReveal })
    : meet
      ? (text: string) => driver.sendMeet(page, text, { onDialog })
      : async (): Promise<NoticeSendResult> => ({ ok: false, reason: 'unsupported_platform' });
  const send = serializeSends<NoticeSendResult>(post, run);
  // Whether the notice went out, which on Meet also means the chat panel has been opened.
  let noticePosted = false;
  const sendNotice = async (text: string): Promise<NoticeSendResult> => {
    const result = await send(text);
    noticePosted = result.ok;
    return result;
  };
  const notice = createJoinNotice({ text: resolveJoinNotice(env), meetingId: inv.meeting_id, send: sendNotice, emit });
  const commands = listening
    ? createChatCommands({ texts, botName: inv.botName, send, onLeave: controls.leave, onDiscard: controls.discard, meetingId: inv.meeting_id, emit })
    : undefined;

  // The leave notice: says why the bot is leaving on its own.
  const leaveTexts = resolveLeaveNoticeTexts(env);
  const leaveNotice = async (kind: LeaveNoticeKind): Promise<void> => {
    if (!teams && !meet) {
      emit('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: 'unsupported_platform' });
      return;
    }
    const result = await send(leaveTexts[kind]);
    if (result.ok) emit('leave_notice_posted', { meeting_id: inv.meeting_id, kind });
    else emit('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
  };
  if (!notice && !commands) return { leaveNotice };

  let stopKeepalive: (() => void) | undefined;
  let ended = false;
  const afterAdmission: JoinNotice = {
    async post() {
      const reader = async (): Promise<PaneResult> =>
        (await driver.startMeetReader(page)) ? { ok: true } : { ok: false, reason: 'reader_not_started' };
      // Meet: the panel first, through the same queue as the sends so it never clicks the chat
      // button under a post, and the reader on the page that now holds whatever was there.
      let meetChat: PaneResult | undefined;
      if (meet && commands) {
        meetChat = await run(() => driver.loadMeetChat(page, { onDialog }));
        if (meetChat.ok) meetChat = await reader();
      }
      const loadedBeforeNotice = meetChat?.ok === true;
      if (notice) await notice.post();
      if (!commands) return;
      let opened: PaneResult;
      if (teams) {
        // Already open after the notice; opened here when there is no notice, or it failed.
        opened = await driver.openTeamsPane(page, { onReveal: onChatReveal });
      } else if (loadedBeforeNotice || !noticePosted) {
        opened = meetChat ?? { ok: true };
      } else {
        opened = await reader();
      }
      if (opened.ok) emit('chat_listening', { meeting_id: inv.meeting_id });
      else emit('chat_listen_failed', { meeting_id: inv.meeting_id, reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}) });
      if (ended) return;
      const wanted = resolveChatKeepalive(env);
      const mode = teams ? wanted : { nudge: wanted.nudge, refresh: false };
      stopKeepalive = startKeepalive({
        mode,
        nudge: (step) => driver.nudgePointer(page, step),
        refresh: () => run(() => driver.refreshTeamsPane(page, { onReveal: onChatReveal })),
        onRefresh: (result, duration_ms) => {
          if (result.ok) emit('chat_refreshed', { meeting_id: inv.meeting_id, duration_ms });
          else emit('chat_refresh_failed', { meeting_id: inv.meeting_id, reason: result.reason, duration_ms, ...(result.detail ? { detail: result.detail } : {}) });
        },
      });
      if (mode.nudge || mode.refresh) emit('chat_keepalive', { meeting_id: inv.meeting_id, nudge: mode.nudge, refresh: mode.refresh });
    },
  };
  const stop = () => { ended = true; stopKeepalive?.(); };
  return { afterAdmission, commands, stop, leaveNotice };
}
