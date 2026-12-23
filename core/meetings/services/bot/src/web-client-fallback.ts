/**
 * A Teams bot that joins over ACS and, when that client fails before the bot is in the meeting, tries
 * once more as a web client. To the orchestrator it is one client with one join.
 *
 * Only a failure of the client hands over (`clientFailed`, or a client that could not be built). A person's
 * refusal, a lobby that ran out and a meeting that is over are answers about the bot, and asking again under
 * another client would be ignoring them. Once admitted the bot stays on the client it has.
 */
import type { BotStatus } from './contracts.js';
import type { MeetingClient } from './meeting-client.js';

export interface FallbackOptions {
  acs: () => Promise<MeetingClient>;
  webClient: () => Promise<MeetingClient>;
  onFallback: (reason: string, stage: 'joining' | 'lobby') => void;
}

/** How far a join has come. The web client starts from the beginning, and the lifecycle only goes forward. */
const PROGRESS: Partial<Record<BotStatus, number>> = { joining: 0, awaiting_admission: 1, needs_help: 2, active: 3 };

const textOf = (e: unknown): string => String((e as Error)?.message ?? e);

export async function withWebClientFallback({ acs, webClient, onFallback }: FallbackOptions): Promise<MeetingClient> {
  let first: MeetingClient | undefined;
  let buildError: string | undefined;
  try { first = await acs(); } catch (e) { buildError = textOf(e); }

  let current = first;
  let onWebClient = false;
  let leaving = false;
  const notJoined = { ok: false as const, reason: 'not_in_meeting' };

  return {
    join: {
      async join(report) {
        let reached = 0;
        const forward: typeof report = async (status) => {
          const progress = PROGRESS[status] ?? 0;
          if (progress < reached) return;
          reached = progress;
          await report(status);
        };
        let reason = buildError ?? '';
        if (first) {
          const result = await first.join.join(forward);
          const failed = typeof result === 'object' && result.clientFailed;
          if (!failed || leaving) return result;
          reason = result.reason ?? 'no reason given';
        }
        onFallback(reason, reached > 0 ? 'lobby' : 'joining');
        current = undefined;
        await first?.close();
        try {
          const next = await webClient();
          current = next;
          onWebClient = true;
          if (leaving) return { outcome: 'error', reason: 'withdrawn before the join' };
          return await next.join.join(forward);
        } catch (e) {
          return { outcome: 'error', reason: `${reason}; the web client failed too: ${textOf(e)}` };
        }
      },
      onRemoval: (cb) => current?.join.onRemoval(cb) ?? (() => { /* nothing is watched */ }),
      async probeCall() { return await current?.join.probeCall?.() ?? null; },
      async leave(reason) { leaving = true; await current?.join.leave(reason); },
      async withdraw(reason) { leaving = true; await current?.join.withdraw(reason); },
    },
    chat: {
      post: async (text) => current?.chat.post(text) ?? notJoined,
      listen: async (onMessage) => current?.chat.listen(onMessage) ?? notJoined,
      stop: () => current?.chat.stop(),
    },
    capture: {
      async start(sinks) { await current?.capture.start(sinks); },
      async stop() { await current?.capture.stop(); },
    },
    // Time billed before the hand-over stays billed.
    seatSeconds: () => first?.seatSeconds?.(),
    joinPath: () => (onWebClient ? 'web_client' : 'acs'),
    async close() { await current?.close(); },
  };
}
