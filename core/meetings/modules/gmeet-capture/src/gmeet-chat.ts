/**
 * Google Meet chat reader - SHARED browser module, the Meet counterpart of teams-chat.ts. Emits
 * each new in-call chat message as { sender, text }. Pure DOM observation - no audio, no network.
 *
 * Meet gives every message its own id (`data-message-id="spaces/<space>/messages/<id>"`) and keeps
 * the rendered messages in the DOM after the chat panel closes, so the reader looks for them in the
 * whole document rather than inside a panel container, and tells messages apart by that id: the
 * same words sent twice are two messages, one message re-rendered is still one.
 *
 * Meet shows the author once for a run of messages: the run is one group whose first child is a
 * header row (the send time, and the author's name on other people's messages) and whose second
 * holds the messages. The name's own markup has only been seen for the reader's own messages, where
 * the header carries the time alone (Attend playground/meet_chat_probe, 2026-12-10), so the author
 * is read structurally - the header's first text that is not the time - and is empty when there is
 * none. Nothing that acts on a message may depend on who wrote it.
 */

export interface GmeetChatMessage { sender: string; text: string }

export interface GmeetChatOptions {
  log?: (m: string) => void;
  onMessage: (msg: GmeetChatMessage) => void;
  /** Report only messages posted after the reader started. A listener acting on what people write
   *  (the bot's chat commands) must not act on what was written before it listened. */
  skipExisting?: boolean;
  /** How often the document is scanned (ms). Default 1000. */
  pollMs?: number;
}

/** What the reader sees now, with nothing anyone wrote in it - safe to log every few seconds. */
export interface GmeetChatHealth {
  /** Messages in the document right now. */
  rendered: number;
  /** Distinct messages seen since the reader started, skipped ones included. */
  seen: number;
  /** Milliseconds since the last new message appeared, or null before the first. */
  lastNewMs: number | null;
}

export interface GmeetChat {
  destroy(): void;
  health(): GmeetChatHealth;
}

export const gmeetChatMessageSelector = '[data-message-id]';
/** The message's text block; the node also holds the "pin it" hint, which is not the message. */
export const gmeetChatTextSelector = '[jsname="dTKtvb"]';

/** The header's send time, which sits beside the author's name. */
export const gmeetChatTimeSelector = '[jsname="biJjHb"]';
const CLOCK_TIME = /^\d{1,2}:\d{2}(\s*[AP]M)?$/i;

/** The author named in the header of the message's group, or '' when the header names nobody. */
function senderOf(node: Element): string {
  const header = node.parentElement?.parentElement?.firstElementChild;
  if (!header || header === node.parentElement) return '';
  const time = header.querySelector(gmeetChatTimeSelector);
  for (const el of Array.from(header.querySelectorAll('*'))) {
    if (el === time || el.childElementCount !== 0) continue;
    const text = (el.textContent || '').trim();
    if (text && !CLOCK_TIME.test(text)) return text;
  }
  return '';
}

export function createGmeetChat(opts: GmeetChatOptions): GmeetChat {
  const log = opts.log || (() => {});
  const seen = new Set<string>();
  let lastNewAt: number | null = null;

  // The Pin button inside each message repeats the message's id; it is not a message.
  const messageNodes = (): Element[] => Array.from(document.querySelectorAll(gmeetChatMessageSelector))
    .filter((node) => node.getAttribute('role') !== 'button');

  const scan = (silent: boolean): void => {
    for (const node of messageNodes()) {
      const id = node.getAttribute('data-message-id');
      if (!id || seen.has(id)) continue;
      const text = ((node.querySelector(gmeetChatTextSelector) ?? node).textContent || '').trim();
      // A row still rendering has no text yet: leave it unseen so the next scan reads it. Not on
      // the silent scan: a row that was there before the reader started is old whatever its text
      // does later, and must never be reported as new.
      if (!text && !silent) continue;
      seen.add(id);
      lastNewAt = Date.now();
      if (silent) continue;
      try { opts.onMessage({ sender: senderOf(node), text }); } catch { /* never break capture */ }
    }
  };

  scan(Boolean(opts.skipExisting));
  log(`chat reader started, ${seen.size} message(s) already in the chat`);
  const poll = window.setInterval(() => scan(false), opts.pollMs ?? 1000);

  return {
    destroy() { window.clearInterval(poll); },
    health() {
      return {
        rendered: messageNodes().length,
        seen: seen.size,
        lastNewMs: lastNewAt === null ? null : Date.now() - lastNewAt,
      };
    },
  };
}
