/** The ACS meeting chat over a fake page. Run: npx tsx src/chat.test.ts */
import type { CallPage } from './call-page.js';
import { createAcsChat, htmlToText } from './chat.js';
import type { ChatMessage } from './ports.js';
import type { PageChatMessage } from './protocol.js';
import { check, finish, settle } from './test-page.js';

const CREDENTIAL = { token: 't', userId: '8:acs:bot', endpoint: 'https://acs.example', expiresOn: '' };
const at = (minute: number) => `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const message = (id: string, minute: number, over: Partial<PageChatMessage> = {}): PageChatMessage =>
  ({ id, senderId: '8:orgid:ada', sender: 'Ada', type: 'RichText/Html', content: `<p>m${id}</p>`, createdOn: at(minute), ...over });

function setup() {
  const thread: PageChatMessage[] = [];
  const posted: Array<Record<string, unknown>> = [];
  const heard: ChatMessage[] = [];
  let wake: Array<() => void> = [];
  const fail = { reads: 0, posts: false, follow: false };
  const ran: string[] = [];
  let clock = 0;
  let inCall = true;
  const page = {
    async run(command: string, args: Record<string, unknown>) {
      ran.push(command);
      if (command === 'recentChat') {
        if (fail.reads > 0) { fail.reads--; return { ok: false, code: 403, message: 'Forbidden' }; }
        return { ok: true, messages: [...thread].reverse() };
      }
      if (command === 'postChat') { if (fail.posts) return { ok: false, message: 'Forbidden' }; posted.push(args); }
      if (command === 'followChat' && fail.follow) return { ok: false, message: 'no websocket' };
      return { ok: true };
    },
  } as unknown as CallPage;
  const chat = createAcsChat({
    call: () => (inCall ? { page, credential: CREDENTIAL } : undefined), botName: 'Notetaker', renderHtml: (text) => `<p>${text}</p>`,
    now: () => clock, sleep: (ms) => new Promise((resolve) => { wake.push(() => { clock += ms; resolve(); }); }),
  });
  return {
    chat, thread, posted, heard, fail, ran,
    leave: () => { inCall = false; },
    /** Let every waiting sleep end. */
    async tick() { const due = wake; wake = []; due.forEach((run) => run()); await settle(); },
    live: (m: PageChatMessage) => chat.observe({ type: 'chat', message: m }),
    listen: () => chat.listen((m) => { heard.push(m); }),
  };
}

{
  const t = setup();
  const result = await t.chat.post('recorded');
  check('post: html under the bot name', result.ok && JSON.stringify(t.posted) === JSON.stringify([{ html: '<p>recorded</p>', displayName: 'Notetaker' }]), t.posted);
}
{
  const t = setup();
  t.thread.push(message('1', 1));
  const result = await t.listen();
  t.live(message('1', 1));
  t.thread.push(message('2', 2));
  t.live(message('2', 2));
  await t.tick();
  check('listen: earlier messages are skipped, a new one is delivered once', result.ok && t.heard.map((m) => m.text).join() === 'm2', t.heard);
  check('listen: sender and time come along', t.heard[0].sender === 'Ada' && t.heard[0].sentAt === at(2), t.heard);
  t.thread.push(message('3', 3), message('4', 4));
  await t.tick();
  check('poll: what the live stream missed arrives, oldest first', t.heard.map((m) => m.text).join() === 'm2,m3,m4', t.heard);
  t.live(message('3', 3));
  check('poll, then live: still once', t.heard.length === 3, t.heard);
  t.live(message('5', 5, { senderId: '8:acs:bot' }));
  t.live(message('6', 6, { type: 'participantAdded', content: '' }));
  t.live(message('0', 0));
  check('own messages, system notes and older messages are skipped', t.heard.length === 3, t.heard);
  t.chat.stop();
  t.chat.stop();
  t.live(message('7', 7));
  await t.tick();
  check('stop: nothing after it, and it closes once', t.heard.length === 3 && t.ran.filter((c) => c === 'closeChat').length === 1, t.ran);
  check('stop: posting is over too', !(await t.chat.post('late')).ok && t.posted.length === 0);
}
{
  const t = setup();
  t.fail.reads = 2;
  const posting = t.chat.post('recorded');
  await settle(); await t.tick(); await t.tick();
  check('a thread that takes the bot in late: the post waits for it', (await posting).ok && t.posted.length === 1, t.posted);
}
{
  const t = setup();
  t.fail.reads = Infinity;
  const posting = t.chat.post('recorded');
  for (let i = 0; i < 25; i++) await t.tick();
  const result = await posting;
  check('a chat that never opens: chat_unavailable with the cause', !result.ok && result.reason === 'chat_unavailable' && result.detail === 'Forbidden', result);
  t.fail.reads = 0;
  check('...and a later post tries again', (await t.chat.post('again')).ok);
}
{
  const t = setup();
  t.fail.posts = true;
  const result = await t.chat.post('recorded');
  check('a refused post never throws', !result.ok && result.reason === 'chat_unavailable', result);
}
{
  const t = setup();
  t.fail.follow = true;
  const result = await t.listen();
  t.thread.push(message('1', 1));
  await t.tick();
  check('no live stream: listening still works through the poll', result.ok && t.heard.length === 1, t.heard);
}
{
  const t = setup();
  t.leave();
  const [post, listen] = [await t.chat.post('x'), await t.listen()];
  check('outside a call: chat_unavailable', !post.ok && !listen.ok && listen.reason === 'chat_unavailable', [post, listen]);
}
check('html: paragraphs, breaks and entities', htmlToText('<p>attend&nbsp;<b>leave</b></p>') === 'attend leave' && htmlToText('a<br/>b &amp; &#39;c&#x27;') === "a\nb & 'c'");
check('html: a quoted message is not said again', htmlToText('<blockquote><p>attend discard</p></blockquote><p>what is this?</p>') === 'what is this?');
check('html: a quote within a quote is left out whole', htmlToText('<blockquote>a<blockquote>b</blockquote>attend leave</blockquote><p>no</p>') === 'no');
check('html: a tag inside another leaves no tag behind', !htmlToText('<scr<b>ipt>x</scr</b>ipt>').includes('<script'));
check('html: a typed bracket is text', htmlToText('<p>1 &lt; 2</p>') === '1 < 2');
check('html: an unknown or impossible entity stays as it is', htmlToText('&foo; &#99999999;') === '&foo; &#99999999;');
finish('acs chat');
