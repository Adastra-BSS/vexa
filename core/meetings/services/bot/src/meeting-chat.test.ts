/**
 * The bot's use of the meeting chat, per platform: which platforms hear the chat commands, how
 * each posts, what "listening" takes, which keepalive remedies run, and where the leave notice
 * goes. The page drivers (@vexa/join) are replaced by recorders, so this pins the wiring only.
 *
 * Run: npx tsx src/meeting-chat.test.ts
 */
import { hearsChatCommands, meetingChatFor, type MeetingChatDriver } from './meeting-chat.js';
import type { ChatKeepaliveOptions } from './chat-keepalive.js';
import type { Invocation } from './config.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: unknown) => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond || detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`);
  if (!cond) failed++;
};

const TEXTS = {
  BOT_JOIN_NOTICE: 'This meeting is recorded.',
  BOT_CHAT_HELP: 'What I do, and the commands.',
  BOT_CHAT_LEAVE_ACK: 'Leaving.',
  BOT_CHAT_DISCARD_ACK: 'Discarding.',
  BOT_LEAVE_NOTICE_QUIET: 'Nobody spoke, so I am leaving.',
};

function setup(platform: string, env: Record<string, string> = TEXTS) {
  const calls: string[] = [];
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const keepalives: ChatKeepaliveOptions[] = [];
  let stopped = 0;
  const driver: MeetingChatDriver = {
    sendTeams: async (_page, text, options) => { calls.push(`teams:${text}:keepOpen=${Boolean(options?.keepOpen)}`); return { ok: true }; },
    sendMeet: async (_page, text) => { calls.push(`meet:${text}`); return { ok: true }; },
    openTeamsPane: async () => { calls.push('open-teams-pane'); return { ok: true }; },
    loadMeetChat: async () => { calls.push('load-meet-chat'); return { ok: true }; },
    startMeetReader: async () => { calls.push('start-meet-reader'); return true; },
    refreshTeamsPane: async () => { calls.push('refresh-teams-pane'); return { ok: true }; },
    nudgePointer: async (_page, step) => { calls.push(`nudge:${step}`); return true; },
  };
  const controls = { leave: () => calls.push('leave'), discard: () => calls.push('discard') };
  const inv = { platform, botName: 'Attend Notetaker', meeting_id: 7 } as unknown as Invocation;
  const chat = meetingChatFor(inv, env as NodeJS.ProcessEnv, {} as never, controls, {
    driver,
    emit: (event, fields = {}) => events.push({ event, fields }),
    startKeepalive: (options) => { keepalives.push(options); return () => { stopped++; }; },
  });
  const names = () => events.map((e) => e.event);
  return { chat, calls, events, names, keepalives, stoppedCount: () => stopped };
}

check('platforms: Teams and Google Meet hear the chat commands, the rest do not',
  hearsChatCommands('teams') && hearsChatCommands('google_meet') && !hearsChatCommands('zoom') && !hearsChatCommands('jitsi'));

// Google Meet, commands on.
{
  const { chat, calls, events, names, keepalives, stoppedCount } = setup('google_meet');
  check('meet: the commands are on when the help text is set', Boolean(chat.commands));

  await chat.afterAdmission?.post();
  check('meet: the notice is posted through the Meet sender', calls.includes('meet:This meeting is recorded.'), calls);
  // Whatever the panel shows when it first opens was written before the bot listened: the reader
  // starts on a page that already holds it, so none of it can be taken for a new command.
  check('meet: the chat is loaded, then the reader starts, then the notice is posted',
    calls.slice(0, 3).join(',') === 'load-meet-chat,start-meet-reader,meet:This meeting is recorded.', calls);
  check('meet: no Teams pane is opened, and the bot says it listens', !calls.includes('open-teams-pane') && names().includes('chat_listening'), names());
  check('meet: the keepalive nudges the pointer and never reopens a pane',
    keepalives.length === 1 && keepalives[0].mode.nudge && !keepalives[0].mode.refresh, keepalives[0]?.mode);
  const keepaliveEvent = events.find((e) => e.event === 'chat_keepalive');
  check('meet: the keepalive event says nudge only', keepaliveEvent?.fields.nudge === true && keepaliveEvent?.fields.refresh === false, keepaliveEvent);
  await keepalives[0].nudge(3);
  check('meet: a nudge moves the pointer', calls.includes('nudge:3'), calls);

  await chat.commands?.handle({ sender: '', text: 'attend help' });
  check('meet: help is answered in the Meet chat', calls.includes('meet:What I do, and the commands.'), calls);
  await chat.commands?.handle({ sender: '', text: 'Attend: Discard' });
  check('meet: discard is acknowledged, then discards', calls.indexOf('meet:Discarding.') >= 0 && calls.indexOf('discard') > calls.indexOf('meet:Discarding.'), calls);

  await chat.leaveNotice('quiet');
  check('meet: the leave notice is posted in the Meet chat', calls.includes('meet:Nobody spoke, so I am leaving.'), calls);
  check('meet: and reported as posted', events.some((e) => e.event === 'leave_notice_posted' && e.fields.kind === 'quiet'), names());

  chat.stop?.();
  check('meet: stop ends the keepalive', stoppedCount() === 1);
}

// Google Meet, keepalive settings: only the nudge exists there.
{
  const refreshOnly = setup('google_meet', { ...TEXTS, BOT_CHAT_KEEPALIVE: 'refresh' });
  await refreshOnly.chat.afterAdmission?.post();
  check('meet: BOT_CHAT_KEEPALIVE=refresh runs nothing, there is no pane to reopen',
    refreshOnly.keepalives.length === 1 && !refreshOnly.keepalives[0].mode.nudge && !refreshOnly.keepalives[0].mode.refresh
      && !refreshOnly.names().includes('chat_keepalive'), refreshOnly.names());
  const off = setup('google_meet', { ...TEXTS, BOT_CHAT_KEEPALIVE: 'off' });
  await off.chat.afterAdmission?.post();
  check('meet: BOT_CHAT_KEEPALIVE=off runs nothing', !off.keepalives[0].mode.nudge && !off.names().includes('chat_keepalive'));
}

// Google Meet, commands off: the notice still goes out, nobody's chat is read.
{
  const { chat, calls, names, keepalives } = setup('google_meet', { BOT_JOIN_NOTICE: 'This meeting is recorded.' });
  check('meet: no help text, no commands', chat.commands === undefined);
  await chat.afterAdmission?.post();
  check('meet: the notice is still posted', calls.length === 1 && calls[0] === 'meet:This meeting is recorded.', calls);
  check('meet: nothing listens and no keepalive runs', !names().includes('chat_listening') && keepalives.length === 0, names());
}

// Teams is unchanged: the pane stays open for the reader and both remedies run.
{
  const { chat, calls, names, keepalives } = setup('teams');
  await chat.afterAdmission?.post();
  check('teams: the notice keeps the pane open for the reader', calls[0] === 'teams:This meeting is recorded.:keepOpen=true', calls);
  check('teams: the pane is opened for listening', calls.includes('open-teams-pane') && names().includes('chat_listening'), calls);
  check('teams: nudge and refresh both run', keepalives.length === 1 && keepalives[0].mode.nudge && keepalives[0].mode.refresh);
  await keepalives[0].refresh();
  check('teams: a refresh reopens the pane', calls.includes('refresh-teams-pane'), calls);
  await chat.commands?.handle({ sender: 'Tom Hill', text: 'attend leave' });
  check('teams: leave is acknowledged, then leaves', calls.indexOf('leave') > calls.indexOf('teams:Leaving.:keepOpen=true') && calls.includes('teams:Leaving.:keepOpen=true'), calls);
  await chat.leaveNotice('quiet');
  check('teams: the leave notice is posted in the Teams chat', calls.some((c) => c.startsWith('teams:Nobody spoke, so I am leaving.')), calls);
}

// Vexa meeting 58 (2026-12-22): the notice failed, nothing had opened the Meet chat, and the bot
// said it was listening while its reader saw no message for the whole meeting.
{
  const inv = { platform: 'google_meet', botName: 'Attend Notetaker', meeting_id: 58 } as unknown as Invocation;
  const run = async (loads: boolean, noticeOk: boolean, readerStarts = true) => {
    const calls: string[] = [];
    const events: string[] = [];
    const driver: MeetingChatDriver = {
      sendTeams: async () => ({ ok: true }),
      sendMeet: async () => { calls.push('notice'); return noticeOk ? { ok: true } : { ok: false, reason: 'error' }; },
      openTeamsPane: async () => ({ ok: true }),
      loadMeetChat: async () => { calls.push('load'); return loads ? { ok: true } : { ok: false, reason: 'error', detail: 'click timed out' }; },
      startMeetReader: async () => { calls.push('reader'); return readerStarts; },
      refreshTeamsPane: async () => ({ ok: true }),
      nudgePointer: async () => true,
    };
    const chat = meetingChatFor(inv, TEXTS as NodeJS.ProcessEnv, {} as never, { leave: () => {}, discard: () => {} },
      { driver, emit: (event) => { events.push(event); }, startKeepalive: () => () => {} });
    await chat.afterAdmission?.post();
    return { calls: calls.join(','), events };
  };

  const failedNotice = await run(true, false);
  check('meet: a failed notice still leaves the bot listening, on a chat it loaded itself',
    failedNotice.calls === 'load,reader,notice' && failedNotice.events.includes('join_notice_failed') && failedNotice.events.includes('chat_listening'), failedNotice);

  // The notice is the second thing that opens the panel. The reader waits for it, so what the
  // panel shows on that first opening is old to it as well.
  const lateOpen = await run(false, true);
  check('meet: a chat only the notice could open gets its reader after the notice',
    lateOpen.calls === 'load,notice,reader' && lateOpen.events.includes('chat_listening'), lateOpen);

  // No reader on a panel nobody opened: a later post would open it, and its first sight of the
  // chat would turn everything in it into commands.
  const closed = await run(false, false);
  check('meet: a chat that nothing could open gets no reader and is chat_listen_failed',
    closed.calls === 'load,notice' && closed.events.includes('chat_listen_failed') && !closed.events.includes('chat_listening'), closed);

  const noReader = await run(true, true, false);
  check('meet: a reader that could not be started is chat_listen_failed too',
    noReader.events.includes('chat_listen_failed') && !noReader.events.includes('chat_listening'), noReader);
}

// Vexa meeting 65 (2026-12-23): a dialog Meet had open over the call. The log says what became of it.
{
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const inv = { platform: 'google_meet', botName: 'Attend Notetaker', meeting_id: 65 } as unknown as Invocation;
  const chat = meetingChatFor(inv, TEXTS as NodeJS.ProcessEnv, {} as never, { leave: () => {}, discard: () => {} }, {
    driver: {
      sendTeams: async () => ({ ok: true }),
      sendMeet: async (_page, _text, options) => { options?.onDialog?.({ closed: true, by: 'escape', buttons: ['Got it'], chars: 50 }); return { ok: true }; },
      openTeamsPane: async () => ({ ok: true }),
      loadMeetChat: async () => ({ ok: true }),
      startMeetReader: async () => true,
      refreshTeamsPane: async () => ({ ok: true }),
      nudgePointer: async () => true,
    },
    emit: (event, fields = {}) => { events.push({ event, fields }); },
    startKeepalive: () => () => {},
  });
  await chat.afterAdmission?.post();
  const dialog = events.find((e) => e.event === 'chat_dialog');
  check('meet: a dialog closed on the way to a post is logged with what closed it',
    dialog?.fields.meeting_id === 65 && dialog?.fields.by === 'escape' && dialog?.fields.closed === true, events.map((e) => e.event));
}

// A failed Teams pane is reported, as before.
{
  const calls: string[] = [];
  const events: string[] = [];
  const inv = { platform: 'teams', botName: 'Attend Notetaker', meeting_id: 7 } as unknown as Invocation;
  const chat = meetingChatFor(inv, TEXTS as NodeJS.ProcessEnv, {} as never, { leave: () => {}, discard: () => {} }, {
    driver: {
      sendTeams: async () => ({ ok: false, reason: 'chat_disabled' }),
      sendMeet: async () => ({ ok: true }),
      openTeamsPane: async () => { calls.push('open'); return { ok: false, reason: 'chat_disabled' }; },
      loadMeetChat: async () => ({ ok: true }),
      startMeetReader: async () => true,
      refreshTeamsPane: async () => ({ ok: true }),
      nudgePointer: async () => true,
    },
    emit: (event) => events.push(event),
    startKeepalive: () => () => {},
  });
  await chat.afterAdmission?.post();
  check('teams: a pane that cannot be opened is chat_listen_failed', events.includes('chat_listen_failed') && !events.includes('chat_listening'), events);
}

// A platform with no chat sender: nothing is heard, and notices fail loudly.
{
  const { chat, calls, events } = setup('zoom');
  check('zoom: no commands even with a help text', chat.commands === undefined);
  await chat.afterAdmission?.post();
  check('zoom: the join notice fails as unsupported_platform',
    events.some((e) => e.event === 'join_notice_failed' && e.fields.reason === 'unsupported_platform'), events);
  await chat.leaveNotice('quiet');
  check('zoom: the leave notice fails as unsupported_platform, nothing is sent',
    events.some((e) => e.event === 'leave_notice_failed' && e.fields.reason === 'unsupported_platform') && calls.length === 0, calls);
}

if (failed) { console.error(`\nFAIL meeting-chat: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\nPASS meeting-chat: Teams and Google Meet both post, listen and say why they leave.');
