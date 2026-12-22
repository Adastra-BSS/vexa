/**
 * gmeet-chat L2 - the Meet chat reader behind the bot's chat commands, no browser. Drives the real
 * createGmeetChat against an in-memory DOM shim shaped like Meet's in-call chat as the probe saw it
 * (Attend playground/meet_chat_probe): one `[data-message-id]` per message, its text in the
 * `jsname="dTKtvb"` block beside the "pin it" hint.
 * Run: npx tsx src/gmeet-chat.test.ts
 */
import { createGmeetChat, type GmeetChatMessage } from './index.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string) => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'} ${name}${cond || !detail ? '' : ` - ${detail}`}`);
  if (!cond) failed++;
};

// Minimal DOM: `[attr]` and `[attr="v"]` selectors, which is all the reader uses.
class El {
  parentElement: El | null = null;
  constructor(public attrs: Record<string, string> = {}, public kids: El[] = [], public text = '') {
    for (const k of kids) k.parentElement = this;
  }
  get textContent(): string { return this.text + this.kids.map((k) => k.textContent).join(''); }
  get childElementCount(): number { return this.kids.length; }
  get firstElementChild(): El | null { return this.kids[0] ?? null; }
  getAttribute(n: string): string | null { return n in this.attrs ? this.attrs[n] : null; }
  matches(sel: string): boolean {
    if (sel.trim() === '*') return true;
    const m = sel.trim().match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (!m) return false;
    const v = this.getAttribute(m[1]);
    return v != null && (m[2] === undefined || v === m[2]);
  }
  all(): El[] { const out: El[] = []; const w = (e: El) => { for (const k of e.kids) { out.push(k); w(k); } }; w(this); return out; }
  querySelector(sel: string): El | null { return this.all().find((k) => k.matches(sel)) ?? null; }
  querySelectorAll(sel: string): El[] { return this.all().filter((k) => k.matches(sel)); }
}
const message = (text: string, id: string) => new El({ 'data-message-id': `spaces/abc/messages/${id}` }, [
  new El({ jsname: 'dTKtvb' }, [], text),
  new El({ 'data-is-tooltip-wrapper': 'true' }, [], 'Pin message'),
]);
const append = (parent: El, child: El) => { child.parentElement = parent; parent.kids.push(child); };

const g = globalThis as any;
let tick: () => void = () => {};
let cleared = 0;
g.window = { setInterval: (fn: () => void) => { tick = fn; return 1; }, clearInterval: () => { cleared++; } };
const setDoc = (root: El) => { g.document = { querySelectorAll: (s: string) => root.querySelectorAll(s) }; };

// Listening for commands: only what is written after the reader started is reported.
{
  const panel = new El({ role: 'list' }, [message('attend discard', '1')]);
  const body = new El({}, [panel]);
  setDoc(body);
  const out: GmeetChatMessage[] = [];
  const chat = createGmeetChat({ onMessage: (m) => out.push(m), skipExisting: true });
  check('listener: a message already in the chat is not reported', out.length === 0, JSON.stringify(out));

  append(panel, message('attend help', '2'));
  tick();
  check('listener: a message posted after start is reported with its text only',
    out.length === 1 && out[0].text === 'attend help', JSON.stringify(out));
  check('listener: a message with no group header has an empty sender', out[0]?.sender === '');

  tick();
  check('listener: a message still on the page is not reported twice', out.length === 1);

  append(panel, message('attend help', '3'));
  tick();
  check('listener: the same words sent again are a new message', out.length === 2);

  // Meet re-renders the list when the panel is closed and reopened: same ids, new nodes.
  body.kids = [];
  const remounted = new El({ role: 'list' }, [message('attend discard', '1'), message('attend help', '2'), message('attend help', '3'), message('Attend: Leave', '4')]);
  append(body, remounted);
  tick();
  check('listener: a re-rendered chat reports only the message not seen before',
    out.length === 3 && out[2].text === 'Attend: Leave', JSON.stringify(out));

  const health = chat.health();
  check('listener: health counts what is rendered and seen, never the words',
    health.rendered === 4 && health.seen === 4 && health.lastNewMs !== null && health.lastNewMs < 1000
      && !JSON.stringify(health).toLowerCase().includes('attend'), JSON.stringify(health));

  chat.destroy();
  check('listener: destroy stops the poll', cleared === 1);
}

// A row can be in the chat before its text is: one written just before the reader started must
// not turn into a command a second later, when its text renders.
{
  const early = message('', '30');
  const panel = new El({ role: 'list' }, [early]);
  setDoc(new El({}, [panel]));
  const out: GmeetChatMessage[] = [];
  const chat = createGmeetChat({ onMessage: (m) => out.push(m), skipExisting: true });
  early.kids[0].text = 'attend discard';
  tick();
  check('listener: a message already in the chat with its text still to come is not reported', out.length === 0, JSON.stringify(out));

  const late = message('', '31');
  append(panel, late);
  tick();
  late.kids[0].text = 'attend help';
  tick();
  check('listener: a message posted after start is still read once its text is there',
    out.length === 1 && out[0].text === 'attend help', JSON.stringify(out));
  chat.destroy();
}

// Without skipExisting the reader reports what is already there (the extension's use).
{
  setDoc(new El({}, [message('hello', '10')]));
  const out: GmeetChatMessage[] = [];
  const chat = createGmeetChat({ onMessage: (m) => out.push(m) });
  check('reader: existing messages are reported when history is wanted', out.length === 1 && out[0].text === 'hello');
  chat.destroy();
}

// A message whose text block is missing falls back to the whole node; an empty one is dropped.
{
  const bare = new El({ 'data-message-id': 'spaces/abc/messages/20' }, [], 'attend leave');
  const empty = new El({ 'data-message-id': 'spaces/abc/messages/21' }, [], '   ');
  setDoc(new El({}, [bare, empty]));
  const out: GmeetChatMessage[] = [];
  const chat = createGmeetChat({ onMessage: (m) => out.push(m) });
  check('reader: a message without the text block is read from the node', out.length === 1 && out[0].text === 'attend leave', JSON.stringify(out));
  chat.destroy();
}

// The markup a live meeting showed (Attend playground/meet_chat_probe, 2026-12-10): a run of
// messages from one author sits in one group, under a header row holding the send time and, for
// other people's messages, the author. The Pin button inside each message repeats its id.
{
  const row = (text: string, id: string) => new El({ 'data-message-id': `spaces/abc/messages/${id}` }, [
    new El({ jsname: 'dTKtvb' }, [new El({}, [], text)]),
    new El({ role: 'button', 'aria-label': 'Pin message', 'data-message-id': `spaces/abc/messages/${id}` }, [], 'keep'),
  ]);
  const group = (header: El[], rows: El[]) => new El({}, [new El({}, header), new El({}, rows)]);
  const time = () => new El({ jsname: 'biJjHb' }, [], '5:19 PM');
  const theirs = group([new El({}, [], 'Tom Hill'), time()], [row('attend help', '40'), row('attend leave', '41')]);
  const own = group([time()], [row('What I do, and the commands.', '42')]);
  setDoc(new El({}, [theirs, own]));
  const out: GmeetChatMessage[] = [];
  const chat = createGmeetChat({ onMessage: (m) => out.push(m) });
  check('live markup: the Pin button repeating the id is not a second message',
    out.length === 3 && chat.health().rendered === 3, JSON.stringify(out));
  check('live markup: the text is the message, without the Pin hint', out[0]?.text === 'attend help', out[0]?.text);
  check('live markup: the author comes from the group header, for every message of the run',
    out[0]?.sender === 'Tom Hill' && out[1]?.sender === 'Tom Hill', JSON.stringify(out));
  check('live markup: a header with only the send time gives no author', out[2]?.sender === '', out[2]?.sender);
  chat.destroy();
}

// A sink that throws must not stop the reader.
{
  const body = new El({}, []);
  setDoc(body);
  let calls = 0;
  const chat = createGmeetChat({ onMessage: () => { calls++; throw new Error('sink down'); } });
  append(body, message('one', '30'));
  tick();
  append(body, message('two', '31'));
  tick();
  check('reader: a failing sink does not stop later messages', calls === 2);
  chat.destroy();
}

if (failed) { console.error(`\nFAIL gmeet-chat: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\nPASS gmeet-chat: new messages only, keyed by Meet\'s own message id.');
