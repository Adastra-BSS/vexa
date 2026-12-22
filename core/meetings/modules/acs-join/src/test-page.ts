/** A page that runs no browser: it records the commands Node gives and lets a test send the events. */
import type { Page } from 'playwright';
import type { PageChatMessage, PageEvent, PageParticipant } from './protocol.js';

export function fakePage() {
  let emit: (event: PageEvent) => void = () => { throw new Error('the call page is not open'); };
  let closed = false;
  const handlers = new Map<string, () => void>();
  const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
  const answers: Record<string, () => unknown> = {};
  const page = {
    async exposeFunction(_name: string, fn: typeof emit) { emit = fn; },
    async route() { /* nothing is fetched */ },
    async goto() { /* nothing is loaded */ },
    async evaluate(_fn: unknown, { command, args }: { command: string; args: Record<string, unknown> }) {
      if (closed) throw new Error('page closed');
      commands.push({ command, args });
      return answers[command] ? answers[command]() : { ok: true, ...(command === 'recentChat' ? { messages: [] } : {}) };
    },
    on(event: string, fn: () => void) { handlers.set(event, fn); },
    isClosed: () => closed,
    async close() { closed = true; handlers.get('close')?.(); },
  } as unknown as Page;
  return {
    page, commands, answers,
    ran: (command: string) => commands.filter((c) => c.command === command),
    send: (event: PageEvent) => emit(event),
    state: (state: string, at: number, end: { code?: number; subCode?: number } = {}) => emit({ type: 'state', state, at, ...end }),
    roster: (at: number, ...people: Array<Partial<PageParticipant>>) => emit({
      type: 'roster', at, participants: people.map((p, i) => ({ id: `id-${i}`, name: '', speaking: false, ...p })),
    }),
    chat: (message: Partial<PageChatMessage>) => emit({
      type: 'chat', message: { id: '1', senderId: '8:orgid:ada', sender: 'Ada', type: 'RichText/Html', content: '', createdOn: '2026-01-01T10:00:00.000Z', ...message },
    }),
    crash: () => handlers.get('crash')?.(),
  };
}

let failed = 0;
export function check(name: string, ok: boolean, detail: unknown = ''): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` - ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
}
export function finish(suite: string): void {
  console.log(failed ? `${suite}: ${failed} check(s) FAILED` : `${suite}: all checks passed`);
  process.exit(failed ? 1 : 0);
}
/** Let everything already queued run. */
export const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 5); });
