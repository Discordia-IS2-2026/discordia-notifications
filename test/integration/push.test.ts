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
import { createExpoPushSender } from '../../src/push/expo-push-sender.js';
import { createPushNotifier } from '../../src/push/notifier.js';
import { createPushRepository } from '../../src/push/push.repository.js';
import type { WebPushTarget } from '../../src/push/push.repository.js';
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
  const sent: Array<{ target: WebPushTarget; payload: Record<string, unknown> }> = [];
  const sender: PushSender = {
    send: async (target, payload) => {
      sent.push({ target, payload: JSON.parse(payload) });
      const status = responses.get(target.endpoint);
      if (status) throw Object.assign(new Error('push service error'), { statusCode: status });
    },
  };
  const repository = createPushRepository(prisma);
  // Expo: el sender real contra un fetch falso que responde un ticket por mensaje
  // (ok, o DeviceNotRegistered para los tokens en `unregistered`).
  const unregistered = new Set<string>();
  const expoBatches: Array<{ to: string; data: Record<string, unknown> }[]> = [];
  const expo = createExpoPushSender({
    logger: spyLogger().logger,
    removeTarget: (id) => repository.deleteTarget(id),
    fetch: (async (_url: string, init: RequestInit) => {
      const messages = JSON.parse(String(init.body)) as Array<{
        to: string;
        data: Record<string, unknown>;
      }>;
      expoBatches.push(messages);
      const data = messages.map(({ to }, n) =>
        unregistered.has(to)
          ? { status: 'error', details: { error: 'DeviceNotRegistered' } }
          : { status: 'ok', id: `ticket-${n}` },
      );
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch,
    schedule: () => () => undefined,
  });
  const push = createPushNotifier({
    repository,
    sender,
    expo,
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
  const newToken = () => `ExponentPushToken[${randomUUID()}]`;
  const registerDevice = async (userId: string, token: string, platform = 'android') => {
    const response = await request('POST', '/push/devices', userId, { token, platform });
    assert.equal(response.status, 204);
  };
  /** INSERT directo (sin la API) para probar los CHECK de la tabla. */
  const insertRaw = (
    kind: string,
    endpoint: string,
    keys: { p256dh: string | null; auth: string | null },
    platform: string | null,
  ) =>
    prisma.$executeRaw`
      INSERT INTO push_subscriptions (user_id, kind, endpoint, p256dh, auth, platform)
      VALUES (${track('users')}::uuid, ${kind}, ${endpoint}, ${keys.p256dh}, ${keys.auth}, ${platform})
    `;
  const violates = (constraint: string) => (error: unknown) => {
    const text = `${String(error)} ${JSON.stringify(error, Object.getOwnPropertyNames(error ?? {}))}`;
    assert.match(text, new RegExp(constraint));
    return true;
  };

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

  await t.test(
    'the CHECKs: web needs its keys, expo does not; kind and platform are closed sets',
    async () => {
      const noKeys = { p256dh: null, auth: null };

      await assert.rejects(
        insertRaw('web', newEndpoint(), noKeys, null),
        violates('push_subscriptions_web_keys'),
      );
      await assert.rejects(
        insertRaw('web', newEndpoint(), { p256dh: keys.p256dh, auth: null }, null),
        violates('push_subscriptions_web_keys'),
      );
      assert.equal(await insertRaw('expo', newToken(), noKeys, 'android'), 1);
      assert.equal(await insertRaw('expo', newToken(), noKeys, null), 1);
      assert.equal(await insertRaw('web', newEndpoint(), keys, null), 1);
      await assert.rejects(
        insertRaw('apns', newToken(), noKeys, 'ios'),
        violates('push_subscriptions_kind'),
      );
      await assert.rejects(
        insertRaw('expo', newToken(), noKeys, 'windows'),
        violates('push_subscriptions_platform'),
      );
    },
  );

  await t.test(
    'devices are upserted by token, move to the last user, and only the owner deletes',
    async () => {
      const [alice, bob] = [track('users'), track('users')];
      const token = newToken();

      await registerDevice(alice, token);
      const first = await subscriptionOf(token);
      assert.equal(first?.userId, alice);
      assert.equal(first?.kind, 'expo');
      assert.equal(first?.platform, 'android');
      assert.equal(first?.p256dh, null);
      assert.equal(first?.auth, null);

      // Otro usuario inicia sesión en el mismo teléfono: el token pasa a Bob.
      await registerDevice(bob, token, 'ios');
      const moved = await subscriptionOf(token);
      assert.equal(moved?.id, first?.id);
      assert.equal(moved?.userId, bob);
      assert.equal(moved?.platform, 'ios');

      // Alice ya no es dueña: su DELETE no lo borra (y responde 204 igual).
      assert.equal((await request('DELETE', '/push/devices', alice, { token })).status, 204);
      assert.ok(await subscriptionOf(token));
      // El DELETE de dispositivos no borra una suscripción web con ese valor (no hay), ni al revés.
      assert.equal(
        (await request('DELETE', '/push/subscriptions', bob, { endpoint: token })).status,
        204,
      );
      assert.ok(await subscriptionOf(token));
      assert.equal((await request('DELETE', '/push/devices', bob, { token })).status, 204);
      assert.equal(await subscriptionOf(token), null);
    },
  );

  await t.test('listTargets returns browsers and devices with the shape of each kind', async () => {
    const userId = track('users');
    const [endpoint, token] = [newEndpoint(), newToken()];
    await subscribe(userId, endpoint);
    await registerDevice(userId, token);

    const targets = await repository.listTargets(userId);
    const web = targets.find((target) => target.kind === 'web');
    const device = targets.find((target) => target.kind === 'expo');
    assert.equal(targets.length, 2);
    assert.deepEqual(web && { ...web, id: undefined }, {
      id: undefined,
      kind: 'web',
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
    });
    assert.deepEqual(device && { ...device, id: undefined }, {
      id: undefined,
      kind: 'expo',
      token,
      platform: 'android',
    });

    // Con el push desactivado no hay destinatarios de ningún tipo.
    await request('PUT', '/push/preferences', userId, { enabled: false });
    assert.deepEqual(await repository.listTargets(userId), []);
  });

  await t.test(
    'a dm.created reaches browsers and devices; DeviceNotRegistered removes the device',
    async () => {
      const [alice, bob] = [track('users'), track('users')];
      const conversation = track('conversations');
      const [laptop, phone, oldPhone] = [newEndpoint(), newToken(), newToken()];
      await subscribe(bob, laptop);
      await registerDevice(bob, phone);
      await registerDevice(bob, oldPhone);
      unregistered.add(oldPhone);
      const batchesBefore = expoBatches.length;

      const event = await dm(conversation, alice, bob, 9);

      assert.equal(sentTo(laptop).length, 1);
      const batches = expoBatches.slice(batchesBefore);
      assert.equal(batches.length, 1, 'one Expo batch per effect');
      assert.deepEqual(batches[0]?.map((message) => message.to).sort(), [phone, oldPhone].sort());
      assert.deepEqual(batches[0]?.[0]?.data, {
        type: 'dm',
        conversationId: conversation,
        messageId: event.messageId,
      });
      assert.equal(await subscriptionOf(oldPhone), null);
      assert.ok(await subscriptionOf(phone));
    },
  );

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
