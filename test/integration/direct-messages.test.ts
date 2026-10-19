import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import {
  createEventProcessor,
  projectMessagingEvent,
} from '../../src/consumers/event-processor.js';
import type { DmCreatedEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { timeuuidFor } from '../helpers/timeuuid.js';
import { assertProblemDetails } from '../helpers/problem-details.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). Los DMs se
// cargan con el mismo procesador que usa el consumidor de messaging, y se leen
// por la API real. Cada caso usa usuarios y conversaciones nuevos.

// En el pasado: el ack recorta a now() y el ack-all usa now().
const at = (minute: number): Date => new Date(Date.UTC(2026, 8, 1, 12, minute));

interface UnreadResponse {
  servers: unknown[];
  directs: Array<{ conversationId: string; lastMessageAt: string; unreadCount: number }>;
}

test('direct messages read-states against PostgreSQL', async (t) => {
  const created = { events: [] as string[], users: [] as string[], conversations: [] as string[] };
  const newUser = () => {
    const id = randomUUID();
    created.users.push(id);
    return id;
  };
  const newConversation = () => {
    const id = randomUUID();
    created.conversations.push(id);
    return id;
  };

  // Efectos de tiempo real de la proyección y del ack, para verificarlos.
  const published: RealtimeEffect[] = [];
  const directReads: Array<Record<string, unknown>> = [];
  const realtime: RealtimeNotifier = {
    publish: (effects) => published.push(...effects),
    channelRead: () => undefined,
    allRead: () => undefined,
    directRead: (userId, conversationId, lastReadAt, unreadCount) =>
      directReads.push({
        userId,
        conversationId,
        lastReadAt: lastReadAt.toISOString(),
        unreadCount,
      }),
  };
  const process = createEventProcessor(prisma, projectMessagingEvent, realtime);

  /** Publica (vía el procesador) un dm.created y devuelve el evento. */
  const dm = async (
    conversationId: string,
    senderId: string,
    recipientId: string,
    createdAt: Date,
    overrides: Partial<DmCreatedEvent> = {},
  ) => {
    const event: DmCreatedEvent = {
      eventId: randomUUID(),
      type: 'dm.created',
      conversationId,
      messageId: timeuuidFor(createdAt),
      senderId,
      recipientId,
      createdAt,
      ...overrides,
    };
    created.events.push(event.eventId);
    const outcome = await process(event);
    return { event, outcome };
  };

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    realtime,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      app.close((error) => (error ? reject(error) : resolve())),
    );
    const conversationId = { in: created.conversations };
    await prisma.directInboxMessage.deleteMany({ where: { conversationId } });
    await prisma.directReadState.deleteMany({ where: { conversationId } });
    await prisma.directConversation.deleteMany({ where: { conversationId } });
    await prisma.userSetting.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const unread = async (userId: string): Promise<UnreadResponse> => {
    const response = await fetch(`${base}/read-states`, { headers: { 'x-user-id': userId } });
    assert.equal(response.status, 200);
    return (await response.json()) as UnreadResponse;
  };
  /** unreadCount por conversación del usuario. */
  const counts = async (userId: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await unread(userId)).directs.map((d) => [d.conversationId, d.unreadCount]),
    );
  const ack = (userId: string, conversationId: string, lastMessageId: string) =>
    fetch(`${base}/read-states/directs/${conversationId}/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: JSON.stringify({ lastMessageId }),
    });
  const ackAll = (userId: string) =>
    fetch(`${base}/read-states/ack-all`, { method: 'POST', headers: { 'x-user-id': userId } });
  const lastMessageAt = async (conversationId: string) =>
    (
      await prisma.directConversation.findUnique({ where: { conversationId } })
    )?.lastMessageAt.toISOString();

  await t.test(
    'the first DM creates the conversation: 1 for the recipient, 0 for the sender',
    async () => {
      const [alice, bob] = [newUser(), newUser()];
      const conversation = newConversation();

      const { outcome } = await dm(conversation, alice, bob, at(1));

      assert.equal(outcome, 'applied');
      const row = await prisma.directConversation.findUnique({
        where: { conversationId: conversation },
      });
      assert.deepEqual([row?.firstUserId, row?.secondUserId], [alice, bob].sort());
      assert.deepEqual(await unread(bob), {
        servers: [],
        directs: [
          { conversationId: conversation, lastMessageAt: at(1).toISOString(), unreadCount: 1 },
        ],
      });
      assert.deepEqual(await counts(alice), {});
    },
  );

  await t.test('several DMs add up and the conversation keeps the last message', async () => {
    const [alice, bob] = [newUser(), newUser()];
    const conversation = newConversation();

    for (const minute of [1, 2, 3]) await dm(conversation, alice, bob, at(minute));

    assert.deepEqual(await counts(bob), { [conversation]: 3 });
    assert.equal(await lastMessageAt(conversation), at(3).toISOString());
  });

  await t.test(
    'a partial ack leaves the later DMs; a total ack clears the conversation',
    async () => {
      const [alice, bob] = [newUser(), newUser()];
      const conversation = newConversation();
      const { event: first } = await dm(conversation, alice, bob, at(1));
      await dm(conversation, alice, bob, at(2));
      const { event: last } = await dm(conversation, alice, bob, at(3));

      assert.equal((await ack(bob, conversation, first.messageId)).status, 204);
      assert.deepEqual(await counts(bob), { [conversation]: 2 });
      assert.deepEqual(directReads.at(-1), {
        userId: bob,
        conversationId: conversation,
        lastReadAt: at(1).toISOString(),
        unreadCount: 2,
      });

      assert.equal((await ack(bob, conversation, last.messageId)).status, 204);
      assert.deepEqual(await counts(bob), {});
      assert.equal(directReads.at(-1)?.unreadCount, 0);
    },
  );

  await t.test('ack-all also clears DMs; a later DM counts again', async () => {
    const [alice, bob] = [newUser(), newUser()];
    const conversation = newConversation();
    await dm(conversation, alice, bob, at(1));

    assert.equal((await ackAll(bob)).status, 204);
    assert.deepEqual(await counts(bob), {});

    // read_all_at es now() de la base: un DM posterior vuelve a contar.
    await dm(conversation, alice, bob, new Date(Date.now() + 60_000));
    assert.deepEqual(await counts(bob), { [conversation]: 1 });
  });

  await t.test(
    'a duplicated event does not count twice, nor the same message with another eventId',
    async () => {
      const [alice, bob] = [newUser(), newUser()];
      const conversation = newConversation();
      const { event } = await dm(conversation, alice, bob, at(1));

      assert.equal(await process(event), 'duplicate');
      const replay = await dm(conversation, alice, bob, at(1), { messageId: event.messageId });
      assert.equal(replay.outcome, 'ignored');

      assert.deepEqual(await counts(bob), { [conversation]: 1 });
      assert.equal(
        await prisma.directInboxMessage.count({ where: { conversationId: conversation } }),
        1,
      );
    },
  );

  await t.test('an out-of-order DM counts but never moves last_message_at back', async () => {
    const [alice, bob] = [newUser(), newUser()];
    const conversation = newConversation();
    await dm(conversation, alice, bob, at(10));

    const { outcome } = await dm(conversation, alice, bob, at(5));

    assert.equal(outcome, 'applied');
    assert.equal(await lastMessageAt(conversation), at(10).toISOString());
    assert.deepEqual(await counts(bob), { [conversation]: 2 });
  });

  await t.test('the sender reply reads what they had unread in the conversation', async () => {
    const [alice, bob] = [newUser(), newUser()];
    const conversation = newConversation();
    await dm(conversation, alice, bob, at(1));
    await dm(conversation, alice, bob, at(2));
    published.length = 0;

    await dm(conversation, bob, alice, at(3));

    assert.deepEqual(await counts(bob), {});
    assert.deepEqual(await counts(alice), { [conversation]: 1 });
    assert.deepEqual(
      published.map((effect) => [effect.type, 'userId' in effect ? effect.userId : null]),
      [
        ['dm.activity', alice],
        ['dm.read', bob],
      ],
    );
    const read = published.find((effect) => effect.type === 'dm.read');
    assert.equal(read?.type === 'dm.read' && read.unreadCount, 0);
  });

  await t.test(
    'a non participant gets 404 on the ack, and so does an unknown conversation',
    async () => {
      const [alice, bob, mallory] = [newUser(), newUser(), newUser()];
      const conversation = newConversation();
      const { event } = await dm(conversation, alice, bob, at(1));
      const before = directReads.length;

      for (const [user, id] of [
        [mallory, conversation],
        [bob, newConversation()],
      ] as const) {
        const path = `/read-states/directs/${id}/ack`;
        await assertProblemDetails(await ack(user, id, event.messageId), {
          status: 404,
          detail: 'conversation not found',
          instance: path,
        });
      }

      assert.equal(directReads.length, before);
      assert.equal(await prisma.directReadState.count({ where: { userId: mallory } }), 0);
    },
  );

  await t.test(
    'an event whose participants do not match the conversation changes nothing',
    async () => {
      const [alice, bob, mallory] = [newUser(), newUser(), newUser()];
      const conversation = newConversation();
      await dm(conversation, alice, bob, at(1));

      const { outcome } = await dm(conversation, alice, mallory, at(5));

      assert.equal(outcome, 'ignored');
      assert.deepEqual(await counts(mallory), {});
      assert.equal(await lastMessageAt(conversation), at(1).toISOString());
    },
  );

  await t.test('channels are untouched: `servers` stays empty for DM-only users', async () => {
    const [alice, bob] = [newUser(), newUser()];
    await dm(newConversation(), alice, bob, at(1));

    assert.deepEqual((await unread(bob)).servers, []);
    assert.equal(await prisma.readState.count({ where: { userId: { in: [alice, bob] } } }), 0);
  });
});
