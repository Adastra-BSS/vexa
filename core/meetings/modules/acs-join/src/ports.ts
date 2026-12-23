/** The meeting client this module provides, and what it needs from its host. The shapes are the bot's own
 *  ports (join, chat, capture and its sinks), restated because a module never imports a service. */

export interface AcsCredential {
  token: string;
  /** The bot's own ACS user id, which marks its messages and its participant entry. */
  userId: string;
  /** The ACS resource, for the chat. */
  endpoint: string;
  expiresOn: string;
}

export type JoinStatus = 'awaiting_admission' | 'needs_help' | 'active';
export type JoinOutcome = 'admitted' | 'rejected' | 'timeout' | 'error';
export interface JoinResult {
  outcome: JoinOutcome;
  reason?: string;
  /** The join failed on this client, not on a decision about the bot: nobody in the meeting refused it and
   *  the meeting is not known to be over, so another client may still try. */
  clientFailed?: true;
}
/** Thrown by `fetchCredential` when no client of this bot has a meeting to join any more. */
export class MeetingClosedError extends Error {}
export type RemovalKind = 'removed_by_participant' | 'ended' | 'connection_lost';

export interface ChatMessage { sender: string; text: string; sentAt?: string }
export type ChatResult = { ok: true } | { ok: false; reason: string; detail?: string };
export type ChatPostResult = { ok: true; format: 'html' } | { ok: false; reason: string; detail?: string };

export interface CaptureSinks {
  /** Absent when the meeting is not recorded. */
  recording?: { chunk(key: string, seq: number, isFinal: boolean, format: 'webm' | 'wav', bytes: Uint8Array): void };
  speakerTimeline: { record(name: string, tMs: number, isEnd?: boolean): void; markRecordingStart(tMs: number): void };
  presence: {
    observe(names: readonly string[], tMs: number): void;
    observeCoverage(named: number, participants: number): void;
    markRecordingStart(tMs: number): void;
  };
  remoteAudio: {
    ready(): void;
    unavailable(): void;
    observeRemoteEnergy(energy: number): void;
    observeRemoteSource(): void;
    observeRoster(report: { participants: number; named: number; bots: number; selfExcluded?: boolean }): void;
  };
}

export type Log = (event: string, fields: Record<string, unknown>) => void;

export interface AcsMeetingClient {
  join: {
    join(report: (status: JoinStatus) => void | Promise<void>): Promise<JoinResult>;
    onRemoval(cb: (kind?: RemovalKind) => void): () => void;
    probeCall(): Promise<{ hangupVisible: boolean; pageClosed: boolean }>;
    leave(reason: string): Promise<void>;
    withdraw(reason: string): Promise<void>;
  };
  chat: {
    post(text: string): Promise<ChatPostResult>;
    listen(onMessage: (message: ChatMessage) => void): Promise<ChatResult>;
    stop(): void;
  };
  capture: { start(sinks: CaptureSinks): Promise<void>; stop(): Promise<void> };
  /** Billed time in the call so far, lobby included; undefined when the call never began. */
  seatSeconds(): number | undefined;
  close(): Promise<void>;
}
