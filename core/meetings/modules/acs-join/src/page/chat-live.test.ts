/** Live chat delivery over a client that, like the SDK's, refuses a subscription before it is connected.
 *  Run: npx tsx src/page/chat-live.test.ts */
import { check, finish } from '../test-page.js';
import type { PageChatMessage } from '../protocol.js';
import { followLive } from './chat-live.js';

type Chat = Parameters<typeof followLive>[0];

function client(connect: () => Promise<void> = async () => {}) {
  let connected = false;
  let handler: ((message: unknown) => void) | undefined;
  return {
    chat: {
      async startRealtimeNotifications() { await connect(); connected = true; },
      on(_event: string, listener: (message: unknown) => void) {
        if (!connected) throw new Error('You must call startRealtimeNotifications before you can subscribe to events.');
        handler = listener;
      },
    } as unknown as Chat,
    receive: (message: unknown) => handler?.(message),
  };
}

{
  const { chat, receive } = client();
  const taken: PageChatMessage[] = [];
  await followLive(chat, (message) => { taken.push(message); });
  receive({
    id: '1', type: 'RichText/Html', message: '<p>attend help</p>', createdOn: new Date('2026-01-01T10:00:00Z'),
    sender: { kind: 'microsoftTeamsUser', microsoftTeamsUserId: 'ada' }, senderDisplayName: 'Ada',
  });
  check('live: a new message is handed on as the page reports it', JSON.stringify(taken) === JSON.stringify([{
    id: '1', type: 'RichText/Html', content: '<p>attend help</p>', createdOn: '2026-01-01T10:00:00.000Z', senderId: '8:orgid:ada', sender: 'Ada',
  }]), taken);
}
{
  const { chat } = client(async () => { throw new Error('no websocket'); });
  const cause = await followLive(chat, () => {}).then(() => undefined, (e: Error) => e.message);
  check('live: a connection that fails is the caller\'s to report', cause === 'no websocket', cause);
}
finish('acs live chat');
