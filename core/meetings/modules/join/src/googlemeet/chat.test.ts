/**
 * Google Meet in-call chat send - the routine behind the Attend join notice on Meet.
 *
 * Drives sendGoogleMeetChatMessage against a fake page whose DOM is a real jsdom document, shaped
 * like the live Meet panel (Attend playground/meet_chat_probe, 2026-10-29): a "Chat with everyone"
 * toggle, a "Send a message" textarea and a Send button with the same label, and messages carrying
 * `data-message-id`. Meet's chat is plain text, so the notice's markdown is always typed plain.
 *
 * Run: npx tsx src/googlemeet/chat.test.ts
 */

import { JSDOM } from 'jsdom';
import type { ChatPage } from '../msteams/chat';
import { loadGoogleMeetChat, sendGoogleMeetChatMessage } from './chat';
import { googleChatButtonSelectors, googleChatInputSelectors, googleChatSendButtonSelectors } from './selectors';

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

interface FakeOptions {
  chatButton?: 'present' | 'absent';
  /** The toolbar is still rendering: no chat button until this many waits have passed. */
  buttonAfterWaits?: number;
  panelOpen?: boolean;
  /** Whether opening the panel shows a compose box. */
  inputInPanel?: boolean;
  /** The host turned "Let participants send messages" off: the box shows but is disabled. */
  inputEnabled?: boolean;
  /** Whether Enter sends the composed message. */
  enterSends?: boolean;
  /** Whether clicking the Send button sends it. */
  sendButtonSends?: boolean;
  /** Make every click throw, as a detached page does. */
  clickThrows?: boolean;
  /** What a throwing click says. */
  clickError?: string;
  /** A modal dialog Meet opened over the call: its buttons, and what closes it. */
  dialog?: { buttons: string[]; escapeCloses?: boolean; buttonCloses?: boolean };
}

function fakePage(opts: FakeOptions = {}) {
  const { chatButton = 'present', inputInPanel = true, inputEnabled = true, clickThrows = false } = opts;
  const { enterSends = true, sendButtonSends = true } = opts;
  let panelOpen = opts.panelOpen ?? false;
  let waits = 0;
  let composed = '';
  let delivered = 0;
  const actions: string[] = [];
  const dom = new JSDOM('<!doctype html><html><body><div id="dialogs"></div><div id="panel"></div><div id="list"></div></body></html>');
  const doc = dom.window.document;
  // jsdom lays nothing out; everything in this fake's DOM is on screen.
  dom.window.Element.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList; };
  let dialogOpen = Boolean(opts.dialog);
  const renderDialog = () => {
    doc.getElementById('dialogs')!.innerHTML = dialogOpen
      ? `<div class="VfPpkd-Sx9Kwc VfPpkd-Sx9Kwc-OWXEXe-FNFY6c"><div role="dialog" aria-modal="true"><p>Dana Guest is from outside your organization</p>${
        opts.dialog!.buttons.map((b) => `<button>${b}</button>`).join('')}</div></div>`
      : '';
    for (const button of Array.from(doc.querySelectorAll('#dialogs button'))) {
      button.addEventListener('click', () => {
        actions.push(`dialog-button:${button.textContent}`);
        if (opts.dialog!.buttonCloses ?? true) { dialogOpen = false; renderDialog(); }
      });
    }
  };
  const render = () => {
    // The typed text goes into the textarea's value, as in a browser; its textContent stays empty.
    doc.getElementById('panel')!.innerHTML = panelOpen && inputInPanel
      ? '<textarea aria-label="Send a message" placeholder="Send a message"></textarea>'
      : '';
    const box = doc.querySelector('textarea');
    if (box) box.value = composed;
  };
  render();
  renderDialog();

  const buttonShown = () => chatButton === 'present' && waits >= (opts.buttonAfterWaits ?? 0);
  const isChatButton = (sel: string) => googleChatButtonSelectors.includes(sel);
  const isInput = (sel: string) => googleChatInputSelectors.includes(sel);
  const isSendButton = (sel: string) => googleChatSendButtonSelectors.includes(sel);
  const deliver = () => {
    const message = doc.createElement('div');
    message.setAttribute('data-message-id', `spaces/abc/messages/${++delivered}`);
    message.textContent = composed;
    doc.getElementById('list')!.appendChild(message);
    composed = '';
    render();
  };

  const page: ChatPage = {
    locator(sel: string) {
      return {
        first() {
          return {
            async isVisible() {
              if (isChatButton(sel)) return buttonShown();
              if (isInput(sel) || isSendButton(sel)) return panelOpen && inputInPanel;
              return false;
            },
            async isEnabled() {
              return isInput(sel) ? inputEnabled : true;
            },
            async click() {
              if (clickThrows) throw new Error(opts.clickError ?? 'Target page, context or browser has been closed');
              if (dialogOpen) throw new Error('locator.click: Timeout 30000ms exceeded. <div> subtree intercepts pointer events');
              if (isChatButton(sel)) {
                panelOpen = !panelOpen;
                actions.push(panelOpen ? 'open-panel' : 'close-panel');
                render();
              } else if (isInput(sel)) {
                actions.push('focus-input');
              } else if (isSendButton(sel)) {
                actions.push('click-send');
                if (sendButtonSends && composed) deliver();
              }
            },
          };
        },
      };
    },
    keyboard: {
      async insertText(text: string) { composed += text; actions.push(`type:${text}`); render(); },
      async press(key: string) {
        actions.push(`press:${key}`);
        if (key === 'Escape') { if (dialogOpen && opts.dialog!.escapeCloses) { dialogOpen = false; renderDialog(); } return; }
        if (key === 'Shift+Enter') { composed += '\n'; render(); return; }
        if (key === 'Enter' && enterSends) deliver();
      },
    },
    async evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> {
      (globalThis as any).document = doc;
      return fn(arg);
    },
    async waitForTimeout() { waits++; },
  };
  return { page, actions, isPanelOpen: () => panelOpen, messages: () => Array.from(doc.querySelectorAll('[data-message-id]')).map((m) => m.textContent) };
}

const FAST = { buttonTimeoutMs: 20, inputTimeoutMs: 20, renderTimeoutMs: 20, pollMs: 1 };
const NOTICE = 'This meeting is recorded by Attend Notetaker.\nTato schuzka je nahravana.';

(async () => {
  console.log('\n=== posting into a closed panel ===');
  {
    const { page, actions, isPanelOpen } = fakePage();
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('result is ok', result.ok, true);
    check('reports how long each wait took', result.ok && Object.keys(result.timings), ['button_ms', 'input_ms', 'delivery_ms']);
    check('opens the panel, types each line with Shift+Enter between, sends with Enter, closes the panel', actions, [
      'open-panel',
      'focus-input',
      'type:This meeting is recorded by Attend Notetaker.',
      'press:Shift+Enter',
      'type:Tato schuzka je nahravana.',
      'press:Enter',
      'close-panel',
    ]);
    check('the panel is closed again', isPanelOpen(), false);
  }

  console.log('\n=== posting into an already open panel ===');
  {
    const { page, actions, isPanelOpen } = fakePage({ panelOpen: true });
    const result = await sendGoogleMeetChatMessage(page, 'one line', FAST);
    check('result is ok', result.ok, true);
    check('does not touch the chat button', actions.includes('open-panel') || actions.includes('close-panel'), false);
    check('leaves the panel open as it found it', isPanelOpen(), true);
  }

  console.log('\n=== the notice markdown, as Meet shows plain text ===');
  {
    const { page, actions, messages } = fakePage();
    const result = await sendGoogleMeetChatMessage(page, '**EN:** Attend records this.\n- **Retention:** 3 years\n- [FAQ](https://example.com/faq)\n\nCommands: attend help', FAST);
    check('typed plain: no bold markers, a link as "text: url", a bullet keeps its dash', actions.filter((a) => a.startsWith('type:')), [
      'type:EN: Attend records this.',
      'type:- Retention: 3 years',
      'type:- FAQ: https://example.com/faq',
      'type:Commands: attend help',
    ]);
    check('a blank line between paragraphs is two line breaks', actions.filter((a) => a === 'press:Shift+Enter').length, 4);
    check('says it went plain', result.ok && result.format, 'plain');
    check('one message, with its line breaks', messages(), ['EN: Attend records this.\n- Retention: 3 years\n- FAQ: https://example.com/faq\n\nCommands: attend help']);
  }

  console.log('\n=== a message Enter did not send ===');
  {
    const { page, actions } = fakePage({ panelOpen: true, enterSends: false });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('text left in the box is sent with the Send button', [result.ok, actions.includes('click-send')], [true, true]);
    check('...and the result says it needed the button', result.ok && result.resent, true);
  }
  {
    const { page, actions } = fakePage({ panelOpen: true });
    await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('Enter that sends needs no button', actions.includes('click-send'), false);
  }
  {
    const { page } = fakePage({ panelOpen: true, enterSends: false, sendButtonSends: false });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('a message that never left the box says so', [!result.ok && result.reason, !result.ok && result.detail], ['not_rendered', 'text left in the compose box']);
  }

  console.log('\n=== the toolbar is still settling right after admission ===');
  {
    const { page } = fakePage({ buttonAfterWaits: 3 });
    check('a chat button that renders late is waited for', (await sendGoogleMeetChatMessage(page, NOTICE, FAST)).ok, true);
  }

  console.log('\n=== chat unavailable ===');
  {
    const { page, actions } = fakePage({ chatButton: 'absent' });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('no chat button -> chat_disabled', [!result.ok && result.reason, !result.ok && result.detail], ['chat_disabled', 'no chat button']);
    check('nothing typed', actions.filter((a) => a.startsWith('type:')), []);
  }
  {
    const { page, actions, isPanelOpen } = fakePage({ inputEnabled: false });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('the host let nobody send messages -> chat_disabled', [!result.ok && result.reason, !result.ok && result.detail], ['chat_disabled', 'compose box disabled']);
    check('...nothing typed, and the panel it opened is closed again', [actions.filter((a) => a.startsWith('type:')), isPanelOpen()], [[], false]);
  }
  {
    const { page, isPanelOpen } = fakePage({ inputInPanel: false });
    check('a panel without a compose box -> input_not_found', await sendGoogleMeetChatMessage(page, NOTICE, FAST), { ok: false, reason: 'input_not_found' });
    check('...and the panel it opened is closed again', isPanelOpen(), false);
  }

  console.log('\n=== a broken page never throws out of the routine ===');
  {
    const { page } = fakePage({ clickThrows: true });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('-> error with the cause attached', [result.ok, !result.ok && result.reason, !result.ok && /closed/.test(result.detail ?? '')], [false, 'error', true]);
  }
  // Vexa meeting 58 (2026-12-22): the browser's error names what was in the way of the click only
  // after the element it resolved, some 300 characters in, and the detail was cut before that.
  {
    const blocked = `locator.click: Timeout 30000ms exceeded.\nCall log:\n${'  - waiting for the button\n'.repeat(12)}  - <div class="overlay"> intercepts pointer events`;
    const { page } = fakePage({ clickThrows: true, clickError: blocked });
    const sent = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    const loaded = await loadGoogleMeetChat(page, FAST);
    check('a blocked click keeps the part that names the blocker',
      [!sent.ok && /intercepts pointer events/.test(sent.detail ?? ''), !loaded.ok && /intercepts pointer events/.test(loaded.detail ?? '')], [true, true]);
    const { page: noisy } = fakePage({ clickThrows: true, clickError: 'x'.repeat(5000) });
    const long = await sendGoogleMeetChatMessage(noisy, NOTICE, FAST);
    check('...and an endless error is still bounded', !long.ok && (long.detail ?? '').length, 1500);
  }
  {
    const { page, actions } = fakePage();
    check('blank text -> error', (await sendGoogleMeetChatMessage(page, '  \n ', FAST)).ok, false);
    check('blank text opens nothing', actions, []);
  }

  // Attend dev-rukhun, 2026-12-22, Vexa meeting 58: the join notice failed on its click, the panel
  // was never opened, and the bot's chat reader saw none of the three messages written after it.
  // Meet puts messages into the page only once the panel has been opened.
  console.log('\n=== loading the chat for the reader ===');
  {
    const { page, actions, isPanelOpen } = fakePage();
    check('the panel is opened and closed again', [await loadGoogleMeetChat(page, FAST), actions, isPanelOpen()],
      [{ ok: true }, ['open-panel', 'close-panel'], false]);
  }
  {
    const { page, actions, isPanelOpen } = fakePage({ panelOpen: true });
    check('a panel already open is left as it is', [await loadGoogleMeetChat(page, FAST), actions, isPanelOpen()], [{ ok: true }, [], true]);
  }
  {
    const { page } = fakePage({ buttonAfterWaits: 3 });
    check('a chat button that renders late is waited for', await loadGoogleMeetChat(page, FAST), { ok: true });
  }
  {
    const { page } = fakePage({ chatButton: 'absent' });
    check('no chat button -> chat_disabled', await loadGoogleMeetChat(page, FAST), { ok: false, reason: 'chat_disabled', detail: 'no chat button' });
  }
  {
    const { page, isPanelOpen } = fakePage({ inputInPanel: false });
    check('a panel that never shows its compose box -> input_not_found, and it is closed again',
      [await loadGoogleMeetChat(page, FAST), isPanelOpen()], [{ ok: false, reason: 'input_not_found' }, false]);
  }
  {
    const { page } = fakePage({ clickThrows: true });
    const result = await loadGoogleMeetChat(page, FAST);
    check('a click that fails -> error with the cause, never a throw',
      [result.ok, !result.ok && result.reason, !result.ok && /closed/.test(result.detail ?? '')], [false, 'error', true]);
  }

  // Attend dev-rukhun, 2026-12-23, Vexa meeting 65: with a guest from outside the organisation in
  // the call, Meet had a modal dialog open on the bot's page. Its backdrop took every click, so the
  // bot could post neither a reply nor (meeting 58) its join notice.
  console.log('\n=== a dialog Meet opened over the call ===');
  {
    const seen: unknown[] = [];
    const { page, actions, messages } = fakePage({ dialog: { buttons: ['Got it'], escapeCloses: true } });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, { ...FAST, onDialog: (d) => seen.push(d) });
    check('Escape closes it and the message is posted', [result.ok, messages().length, actions[0]], [true, 1, 'press:Escape']);
    check('...and it is reported by its buttons and size, never its text', seen, [{ closed: true, by: 'escape', buttons: ['Got it'], chars: 50 }]);
  }
  {
    const seen: Array<{ by: string | null }> = [];
    const { page, actions } = fakePage({ dialog: { buttons: ['Got it'] } });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, { ...FAST, onDialog: (d) => seen.push(d) });
    check('a dialog Escape leaves open is closed by its harmless button', [result.ok, actions.includes('dialog-button:Got it'), seen[0]?.by], [true, true, 'button']);
  }
  {
    const seen: unknown[] = [];
    const { page, actions } = fakePage({ dialog: { buttons: ['Leave call', 'Stay'] } });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, { ...FAST, onDialog: (d) => seen.push(d) });
    check('a dialog with other buttons is never clicked', actions.filter((a) => a.startsWith('dialog-button:')), []);
    check('...the post fails at once and names the dialog',
      [!result.ok && result.reason, !result.ok && result.detail], ['chat_disabled', 'a dialog covers the call: buttons=[Leave call | Stay] chars=58']);
    check('...and it is reported as left open', seen, [{ closed: false, by: null, buttons: ['Leave call', 'Stay'], chars: 58 }]);
  }
  {
    const { page } = fakePage({ dialog: { buttons: ['Got it'], buttonCloses: false } });
    const result = await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('a dialog its button does not close fails the post', !result.ok && result.reason, 'chat_disabled');
  }
  {
    const { page, isPanelOpen } = fakePage({ dialog: { buttons: ['OK'], escapeCloses: true } });
    check('loading the chat for the reader closes a dialog too', [await loadGoogleMeetChat(page, FAST), isPanelOpen()], [{ ok: true }, false]);
    const blocked = fakePage({ dialog: { buttons: ['Stay'] } });
    const result = await loadGoogleMeetChat(blocked.page, FAST);
    check('...and says so when it cannot', !result.ok && result.reason, 'chat_disabled');
  }
  {
    const { page, actions } = fakePage();
    await sendGoogleMeetChatMessage(page, NOTICE, FAST);
    check('no dialog, no Escape', actions.includes('press:Escape'), false);
  }

  console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
  if (failed) process.exit(1);
})();
