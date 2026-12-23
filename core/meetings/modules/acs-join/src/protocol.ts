/** What the call page and Node say to each other. The page reports facts in the order they happen; the
 *  decisions - admitted, removed, who was speaking - are all made in Node. */

/** Someone the SDK lists in the call. The bot itself is never one of them. */
export interface PageParticipant {
  id: string;
  /** Empty while Teams has not given a display name. */
  name: string;
  speaking: boolean;
}

export interface PageChatMessage {
  id: string;
  senderId: string;
  sender: string;
  /** The SDK's message type: `text`, `html` and `RichText/Html` carry something a person wrote. */
  type: string;
  content: string;
  /** The service's time, ISO 8601. */
  createdOn: string;
}

export type PageEvent =
  | { type: 'state'; state: string; at: number; code?: number; subCode?: number }
  | { type: 'roster'; at: number; participants: PageParticipant[] }
  /** The loudest sample of the remote audio since the last report. */
  | { type: 'level'; at: number; peak: number }
  | { type: 'recording-started'; at: number }
  | { type: 'chunk'; seq: number; isFinal: boolean; mimeType: string; base64: string }
  | { type: 'chat'; message: PageChatMessage }
  | { type: 'fault'; stage: string; message: string };

export interface PageFailure { ok: false; code?: number; subCode?: number; message: string }
export type PageResult<T extends object = object> = ({ ok: true } & T) | PageFailure;

export interface PageCommands {
  /** Start joining. Resolves once the SDK has accepted the join; how it goes arrives as `state` events. */
  join(args: { token: string; meetingLink: string; displayName: string }): Promise<PageResult>;
  /** Send a still picture, a PNG as base64, as the bot's camera for the rest of the call. */
  showPicture(args: { png: string }): Promise<PageResult>;
  /** Hang up and wait, bounded, for the call to be gone. */
  hangUp(args: object): Promise<PageResult>;
  /** Report the audio level, and record when `timesliceMs` is given. */
  startCapture(args: { timesliceMs?: number }): Promise<PageResult>;
  /** Stop recording; resolves after the last chunk was handed over. */
  stopCapture(args: object): Promise<PageResult>;
  /** The newest messages of the call's chat, newest first. Opens the chat on the first use. */
  recentChat(args: { endpoint: string }): Promise<PageResult<{ messages: PageChatMessage[] }>>;
  /** Report new messages as `chat` events as they arrive. */
  followChat(args: object): Promise<PageResult>;
  postChat(args: { html: string; displayName: string }): Promise<PageResult>;
  closeChat(args: object): Promise<PageResult>;
}

/** The function on the page's window that Node exposes for the events. */
export const EVENT_BINDING = '__acsEvent';
/** The object on the page's window that holds the commands. */
export const COMMANDS_OBJECT = 'acsCall';
