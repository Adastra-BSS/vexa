/**
 * Start the page-side reader behind the bot's chat commands on Google Meet.
 *
 * Meet puts chat messages into the page only once the chat panel has been opened, and what it
 * shows on that first opening can be older than the bot's stay: a pinned message, or the history
 * of a meeting with continuous chat. The reader takes whatever the page holds when it starts as
 * old and reports only what comes after, so it must start on a page whose panel has already been
 * opened - never before, where its first sight of the chat would turn that history into commands.
 * The composition root (meeting-chat.ts) decides when that is; the capture bridge only tears the
 * reader down with the rest of the page-side capture.
 *
 * Messages go to `__vexaChatMessage`, which the capture bridge exposes on the page.
 */
/** The one thing the reader needs of a Playwright page. */
export interface ReaderPage {
  evaluate<R>(fn: () => R): Promise<R>;
}

/** True when the reader runs on the page after this call, false when the page cannot host one. */
export async function startMeetChatReader(page: ReaderPage): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      const w = (globalThis as any) as Record<string, any>;
      if (w.__vexaGmeetChat) return true;
      if (!w.VexaBrowserUtils?.createGmeetChat) return false;
      w.__vexaGmeetChat = w.VexaBrowserUtils.createGmeetChat({
        skipExisting: true,
        log: (m: string) => w.logBot?.('[GmeetChat] ' + m),
        onMessage: (m: { sender: string; text: string }) => w.__vexaChatMessage?.(m.sender, m.text),
      });
      // Counts and ages only: what people write is never logged.
      w.__vexaGmeetChatHealthTimer = (globalThis as any).setInterval(() => {
        try {
          const ch = w.__vexaGmeetChat?.health?.();
          if (ch) w.logBot?.(`[GmeetChat] health rendered=${ch.rendered} seen=${ch.seen} last_new_s=${ch.lastNewMs === null ? 'none' : Math.round(ch.lastNewMs / 1000)}`);
        } catch { /* observability must never break capture */ }
      }, 30_000);
      return true;
    });
  } catch {
    return false;
  }
}
