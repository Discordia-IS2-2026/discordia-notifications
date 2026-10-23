import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import {
  createEventProcessor,
  projectMessagingEvent,
  projectServersEvent,
} from '../../src/consumers/event-processor.js';
import type { DmCreatedEvent, MessageCreatedEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createPushNotifier } from '../../src/push/notifier.js';
import { createPushRepository } from '../../src/push/push.repository.js';
import type { PushTarget } from '../../src/push/push.repository.js';
import type { PushSender } from '../../src/push/web-push-sender.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { spyLogger } from '../helpers/fake-io.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). La API de
// /push y el envío usan el repositorio real; el sender es falso (registra lo
// que se le mandaría al push service). Cada caso usa usuarios y endpoints nuevos.

const at = (minute: number): Date => new Date(Date.UTC(2026, 8, 1, 12, minute));
const keys = {
  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};

test('push notifications against PostgreSQL', async (t) => {
  const created = {
    events: [] as string[],
    users: [] as string[],
    servers: [] as string[],
    channels: [] as string[],
    conversations: [] as string[],
  };
  const track = <K extends keyof typeof created>(kind: K) => {
    const id = randomUUID();
    created[kind].push(id);
    return id;
  };

  // Respuestas del push service por endpoint (por defecto, ok).
  const responses = new Map<string, number>();
  const sent: Array<{ target: PushTarget; payload: Record<string, unknown> }> = [];
  const sender: PushSender = {
    send: async (target, payload) => {
      sent.push({ target, payload: JSON.parse(payload) });
      const status = responses.get(target.endpoint);
      if (status) throw Object.assign(new Error('push service error'), { statusCode: status });
    },
  };
  const repository = createPushRepository(prisma);
  const push = createPushNotifier({
    repository,
    sender,
    logger: spyLogger().logger,
    sleep: async () => undefined,
  });
  const processMessaging = createEventProcessor(prisma, projectMessagingEvent, undefined, push);
  const processServers = createEventProcessor(prisma, projectServersEvent);

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    push: { repository, vapidPublicKey: 'BPublicKey' },
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      app.close((error) => (error ? reject(error) : resolve())),
    );
    const userId = { in: created.users };
    await prisma.pushSubscription.deleteMany({ where: { userId } });
    await prisma.mention.deleteMany({ where: { userId } });
    await prisma.readState.deleteMany({ where: { userId } });
    await prisma.serverMembership.deleteMany({ where: { userId } });
    await prisma.channel.deleteMany({ where: { channelId: { in: created.channels } } });
    const conversationId = { in: created.conversations };
    await prisma.directInboxMessage.deleteMany({ where: { conversationId } });
    await prisma.directReadState.deleteMany({ where: { conversationId } });
    await prisma.directConversation.deleteMany({ where: { conversationId } });
    await prisma.userSetting.deleteMany({ where: { userId } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const request = (method: string, path: string, userId: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const subscribe = async (userId: string, endpoint: string) => {
    const response = await request('POST', '/push/subscriptions', userId, { endpoint, keys });
    assert.equal(response.status, 204);
  };
  const newEndpoint = () => `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
  const subscriptionOf = (endpoint: string) =>
    prisma.pushSubscription.findUnique({ where: { endpoint } });

  const dm = async (
    conversationId: string,
    senderId: string,
    recipientId: string,
    minute: number,
  ) => {
    const event: DmCreatedEvent = {
      eventId: randomUUID(),
      type: 'dm.created',
      conversationId,
      messageId: timeuuidFor(at(minute)),
      senderId,
      recipientId,
      createdAt: at(minute),
    };
    created.events.push(event.eventId);
    assert.equal(await processMessaging(event), 'applied');
    await push.drain();
    return event;
  };

  const sentTo = (endpoint: string) => sent.filter((call) => call.target.endpoint === endpoint);

  await t.test('subscriptions are upserted by endpoint and move to the last user', async () => {
    const [alice, bob] = [track('users'), track('users')];
    const endpoint = newEndpoint();

    await subscribe(alice, endpoint);
    const first = await subscriptionOf(endpoint);
    assert.equal(first?.userId, alice);
    assert.equal(first?.kind, 'web');

    // Otra sesión en el mismo navegador: el mismo endpoint pasa a Bob.
    await subscribe(bob, endpoint);
    const moved = await subscriptionOf(endpoint);
    assert.equal(moved?.id, first?.id);
    assert.equal(moved?.userId, bob);
    assert.ok((moved?.updatedAt.getTime() ?? 0) >= (first?.updatedAt.getTime() ?? 0));

    // Alice ya no es dueña: su DELETE no la borra (y responde 204 igual).
    assert.equal((await request('DELETE', '/push/subscriptions', alice, { endpoint })).status, 204);
    assert.ok(await subscriptionOf(endpoint));
    assert.equal((await request('DELETE', '/push/subscriptions', bob, { endpoint })).status, 204);
    assert.equal(await subscriptionOf(endpoint), null);
    assert.equal((await request('DELETE', '/push/subscriptions', bob, { endpoint })).status, 204);
  });

  await t.test('preferences default to enabled and persist', async () => {
    const userId = track('users');
    const read = async () =>
      (await (await request('GET', '/push/preferences', userId)).json()) as { enabled: boolean };

    assert.deepEqual(await read(), { enabled: true });
    assert.equal(
      (await request('PUT', '/push/preferences', userId, { enabled: false })).status,
      200,
    );
    assert.deepEqual(await read(), { enabled: false });
    // Sin pisar read_all_at (misma fila de user_settings).
    assert.equal((await request('POST', '/read-states/ack-all', userId)).status, 204);
    assert.deepEqual(await read(), { enabled: false });
    assert.ok((await prisma.userSetting.findUnique({ where: { userId } }))?.readAllAt);
  });

  await t.test('a dm.created ends in a push to every device of the recipient', async () => {
    const [alice, bob] = [track('users'), track('users')];
    const conversation = track('conversations');
    const [phone, laptop] = [newEndpoint(), newEndpoint()];
    await subscribe(bob, phone);
    await subscribe(bob, laptop);

    const first = await dm(conversation, alice, bob, 1);
    const second = await dm(conversation, alice, bob, 2);

    for (const endpoint of [phone, laptop]) {
      assert.deepEqual(
        sentTo(endpoint).map((call) => call.payload),
        [first, second].map((event, index) => ({
          type: 'dm',
          title: 'Nuevo mensaje directo',
          body:
            index === 0 ? 'Tenés 1 mensaje directo sin leer' : 'Tenés 2 mensajes directos sin leer',
          tag: `dm:${conversation}`,
          url: `/messages/${conversation}`,
          conversationId: conversation,
          messageId: event.messageId,
          unreadCount: index + 1,
        })),
      );
    }
  });

  await t.test('a message.created with a mention ends in a mention push', async () => {
    const [author, mentioned] = [track('users'), track('users')];
    const [serverId, channelId] = [track('servers'), track('channels')];
    const endpoint = newEndpoint();
    await subscribe(mentioned, endpoint);
    const join = randomUUID();
    created.events.push(join);
    await processServers({
      eventId: join,
      type: 'membership.added',
      payload: { serverId, userId: mentioned, joinedAt: at(0) },
    });

    const event: MessageCreatedEvent = {
      eventId: randomUUID(),
      type: 'message.created',
      channelId,
      messageId: timeuuidFor(at(3)),
      authorId: author,
      createdAt: at(3),
      // La auto-mención no notifica: el autor no recibe push.
      mentions: [mentioned, author],
      serverId,
    };
    created.events.push(event.eventId);
    await subscribe(author, newEndpoint());
    assert.equal(await processMessaging(event), 'applied');
    await push.drain();

    assert.deepEqual(
      sentTo(endpoint).map((call) => call.payload),
      [
        {
          type: 'mention',
          title: 'Nueva mención',
          body: 'Te mencionaron en un canal',
          tag: `mention:${channelId}`,
          url: `/servers/${serverId}/channels/${channelId}`,
          serverId,
          channelId,
          messageId: event.messageId,
          mentionCount: 1,
        },
      ],
    );
    assert.equal(
      sent.some(
        (call) => call.payload.messageId === event.messageId && call.target.endpoint !== endpoint,
      ),
      false,
      'the author gets no push',
    );

    // Reentrega del mismo evento: duplicado, sin push nuevo.
    assert.equal(await processMessaging(event), 'duplicate');
    await push.drain();
    assert.equal(sentTo(endpoint).length, 1);
  });

  await t.test(
    'with push disabled nothing is sent, and the unread state is unchanged',
    async () => {
      const [alice, bob] = [track('users'), track('users')];
      const conversation = track('conversations');
      const endpoint = newEndpoint();
      await subscribe(bob, endpoint);
      await request('PUT', '/push/preferences', bob, { enabled: false });

      await dm(conversation, alice, bob, 4);

      assert.deepEqual(sentTo(endpoint), []);
      // CA2: los indicadores dentro de la app siguen igual.
      const unread = (await (await request('GET', '/read-states', bob)).json()) as {
        directs: Array<{ conversationId: string; unreadCount: number }>;
      };
      assert.deepEqual(
        unread.directs.filter((direct) => direct.conversationId === conversation),
        [{ conversationId: conversation, lastMessageAt: at(4).toISOString(), unreadCount: 1 }],
      );

      await request('PUT', '/push/preferences', bob, { enabled: true });
      await dm(conversation, alice, bob, 5);
      assert.equal(sentTo(endpoint).length, 1);
    },
  );

  await t.test('nothing is sent without subscriptions or once the DM was read', async () => {
    const [alice, bob] = [track('users'), track('users')];
    const conversation = track('conversations');
    const before = sent.length;

    await dm(conversation, alice, bob, 6);
    assert.equal(sent.length, before, 'no subscriptions');

    // Bob se suscribe pero ya leyó todo: el DM tardío no le deja nada sin leer.
    const endpoint = newEndpoint();
    await subscribe(bob, endpoint);
    assert.equal((await request('POST', '/read-states/ack-all', bob)).status, 204);
    await dm(conversation, alice, bob, 7);
    assert.deepEqual(sentTo(endpoint), []);
  });

  await t.test('a 410 from the push service removes the subscription', async () => {
    const [alice, bob] = [track('users'), track('users')];
    const conversation = track('conversations');
    const [gone, alive] = [newEndpoint(), newEndpoint()];
    await subscribe(bob, gone);
    await subscribe(bob, alive);
    responses.set(gone, 410);

    await dm(conversation, alice, bob, 8);

    assert.equal(await subscriptionOf(gone), null);
    assert.ok(await subscriptionOf(alive));
    assert.equal(sentTo(alive).length, 1);
  });
});
