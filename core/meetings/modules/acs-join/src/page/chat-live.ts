/** Live delivery of the chat's new messages. */
import type { ChatClient } from '@azure/communication-chat';
import { getIdentifierRawId } from '@azure/communication-common';
import type { PageChatMessage } from '../protocol.js';

type LiveChat = Pick<ChatClient, 'on' | 'startRealtimeNotifications'>;

/** Hand every new message to `take`. The connection is opened first: until it is, the SDK refuses a
 *  subscription. */
export async function followLive(chat: LiveChat, take: (message: PageChatMessage) => void): Promise<void> {
  await chat.startRealtimeNotifications();
  chat.on('chatMessageReceived', (m) => take({
    id: m.id, type: m.type, content: m.message, createdOn: new Date(m.createdOn).toISOString(),
    senderId: getIdentifierRawId(m.sender), sender: m.senderDisplayName ?? '',
  }));
}
