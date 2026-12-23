/**
 * The meeting's chat, read and written with the bot's ACS identity on the call's own thread. It lives as
 * long as the bot is in the call, apart from the capture: a command written while the bot is packing up
 * is still heard.
 */
import type { CallPage } from './call-page.js';
import type { AcsCredential, ChatMessage, ChatPostResult, ChatResult } from './ports.js';
import type { PageChatMessage, PageEvent } from './protocol.js';

export const CHAT_POLL_MS = 5_000;
/** The thread takes the bot in some time after the call does, so the first use keeps trying for this long. */
export const CHAT_READY_TIMEOUT_MS = 110_000;
const CHAT_RETRY_MS = 5_000;
export const CHAT_UNAVAILABLE = 'chat_unavailable';
/** The message types that carry what a person wrote; the rest are the thread's own notes. */
const WRITTEN = /^(text|html|richtext)/i;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** A tag with its name, or a run of text. A bracket that completes no tag matches neither and is dropped:
 *  one that somebody typed arrives as an entity. */
const HTML_PIECE = /<(\/?)([a-z][a-z0-9]*)?[^<>]*>|[^<]+/gi;
const LINE_END = /^(p|div|li|h[1-6]|tr)$/;

/** The text of a chat message, a line per paragraph. A quoted message is left out: it is not what the
 *  sender says now. */
export function htmlToText(html: string): string {
  let text = '';
  let quotes = 0;
  for (const [piece, closing, name] of html.matchAll(HTML_PIECE)) {
    const tag = name?.toLowerCase();
    if (tag === 'blockquote') quotes = Math.max(0, quotes + (closing ? -1 : 1));
    else if (quotes > 0) continue;
    else if (tag === 'br' || (tag && closing && LINE_END.test(tag))) text += '\n';
    else if (closing === undefined) text += piece;
  }
  return decodeEntities(text).replace(/\u00a0/g, ' ').trim();
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] ?? whole;
    const point = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });
}

export interface AcsChatOptions {
  /** The open call page and the credential it joined with; undefined outside a call. */
  call: () => { page: CallPage; credential: AcsCredential } | undefined;
  botName: string;
  renderHtml: (text: string) => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface AcsChat {
  post(text: string): Promise<ChatPostResult>;
  listen(onMessage: (message: ChatMessage) => void): Promise<ChatResult>;
  stop(): void;
  /** Feed one page event. */
  observe(event: PageEvent): void;
}

export function createAcsChat({ call, botName, renderHtml, sleep, now }: AcsChatOptions): AcsChat {
  let stopped = false;
  let reachable: Promise<void> | undefined;
  let deliver: ((message: ChatMessage) => void) | undefined;
  const seen = new Set<string>();
  // The service's own time of the newest message from before `listen`: comparing its times with each other
  // leaves the bot's clock out of it.
  let after = '';

  const open = () => {
    const current = call();
    if (stopped || !current) throw new Error('not in a call');
    return current;
  };

  async function recent(): Promise<PageChatMessage[]> {
    const { page, credential } = open();
    const result = await page.run('recentChat', { endpoint: credential.endpoint });
    if (!result.ok) throw new Error(result.message);
    return result.messages;
  }

  async function waitUntilReachable(): Promise<void> {
    const deadline = now() + CHAT_READY_TIMEOUT_MS;
    for (;;) {
      try { await recent(); return; } catch (e) {
        if (stopped || !call() || now() + CHAT_RETRY_MS > deadline) throw e;
      }
      await sleep(CHAT_RETRY_MS);
    }
  }

  /** The first successful read of the chat. A failure is not kept, so a later use tries again. */
  const ready = (): Promise<void> => {
    reachable ??= waitUntilReachable().catch((e) => { reachable = undefined; throw e; });
    return reachable;
  };

  const unavailable = (e: unknown) => ({ ok: false as const, reason: CHAT_UNAVAILABLE, detail: String((e as Error)?.message ?? e).slice(0, 200) });

  function take(message: PageChatMessage): void {
    if (stopped || !deliver || seen.has(message.id)) return;
    seen.add(message.id);
    if (message.createdOn <= after || message.senderId === call()?.credential.userId || !WRITTEN.test(message.type)) return;
    const text = /^text$/i.test(message.type) ? message.content : htmlToText(message.content);
    deliver({ sender: message.sender, text, sentAt: message.createdOn });
  }

  async function poll(): Promise<void> {
    while (!stopped && call()) {
      await sleep(CHAT_POLL_MS);
      // A failed read is made up for by the next one.
      const messages = await recent().catch(() => []);
      [...messages].reverse().forEach(take);
    }
  }

  return {
    async post(text) {
      try {
        await ready();
        const result = await open().page.run('postChat', { html: renderHtml(text), displayName: botName });
        return result.ok ? { ok: true, format: 'html' } : unavailable(new Error(result.message));
      } catch (e) { return unavailable(e); }
    },
    async listen(onMessage) {
      try {
        await ready();
        for (const message of await recent()) {
          seen.add(message.id);
          if (message.createdOn > after) after = message.createdOn;
        }
        const { page } = open();
        deliver = onMessage;
        void poll();
        // Without live delivery the poll still brings every message, up to 5 s later.
        await page.run('followChat', {});
        return { ok: true };
      } catch (e) { return unavailable(e); }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      call()?.page.run('closeChat', {}).catch(() => { /* the page is gone, and the chat with it */ });
    },
    observe(event) { if (event.type === 'chat') take(event.message); },
  };
}
