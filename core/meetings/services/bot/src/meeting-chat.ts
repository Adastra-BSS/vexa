/**
 * The bot's use of the meeting chat, over whatever chat its meeting client has: the join notice
 * (BOT_JOIN_NOTICE), the chat commands (BOT_CHAT_HELP and the two replies; an empty help text turns
 * them off) and the leave notices.
 *
 * `afterAdmission` is the hook the orchestrator runs once capture is up: post the notice, then, when
 * the commands are on, start listening. The notice goes out on Teams and Google Meet; elsewhere the
 * client refuses it, so a notice configured there is reported as
 * `join_notice_failed(unsupported_platform)` rather than skipped silently. The commands and the leave
 * notices are Teams only.
 */
import { createChatCommands, resolveChatCommandTexts, type ChatCommands } from './chat-commands.js';
import type { Invocation } from './config.js';
import { createJoinNotice, resolveJoinNotice, type JoinNotice } from './join-notice.js';
import { resolveLeaveNoticeTexts, type LeaveNoticeKind } from './orchestrator.js';
import type { MeetingChat } from './ports.js';
import { botEvent } from './telemetry.js';

export interface BotMeetingChat {
  afterAdmission?: JoinNotice;
  commands?: ChatCommands;
  leaveNotice: (kind: LeaveNoticeKind) => Promise<void>;
}

/** Whether this bot reads the meeting chat for commands. */
export function listensToChat(inv: Invocation, env: NodeJS.ProcessEnv): boolean {
  return inv.platform === 'teams' && Boolean(resolveChatCommandTexts(env).help);
}

export function meetingChatFor(
  inv: Invocation,
  env: NodeJS.ProcessEnv,
  chat: MeetingChat,
  controls: { leave: () => void; discardRequested: () => void; discard: () => void },
): BotMeetingChat {
  const send = (text: string) => chat.post(text);
  const notice = createJoinNotice({ text: resolveJoinNotice(env), meetingId: inv.meeting_id, send });
  const commands = listensToChat(inv, env)
    ? createChatCommands({
      texts: resolveChatCommandTexts(env), botName: inv.botName, send, onLeave: controls.leave,
      onDiscardRequested: controls.discardRequested, onDiscard: controls.discard, meetingId: inv.meeting_id,
    })
    : undefined;
  const leaveTexts = resolveLeaveNoticeTexts(env);
  const leaveNotice = async (kind: LeaveNoticeKind): Promise<void> => {
    if (inv.platform !== 'teams') {
      botEvent('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: 'unsupported_platform' });
      return;
    }
    const result = await send(leaveTexts[kind]);
    if (result.ok) botEvent('leave_notice_posted', { meeting_id: inv.meeting_id, kind });
    else botEvent('leave_notice_failed', { meeting_id: inv.meeting_id, kind, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
  };
  if (!notice && !commands) return { leaveNotice };
  const afterAdmission: JoinNotice = {
    async post() {
      if (notice) await notice.post();
      if (!commands) return;
      const listening = await chat.listen((message) => { void commands.handle(message); });
      if (listening.ok) botEvent('chat_listening', { meeting_id: inv.meeting_id });
      else botEvent('chat_listen_failed', { meeting_id: inv.meeting_id, reason: listening.reason, ...(listening.detail ? { detail: listening.detail } : {}) });
    },
  };
  return { afterAdmission, commands, leaveNotice };
}
