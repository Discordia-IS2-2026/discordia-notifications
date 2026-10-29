import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createAdapter } from '@socket.io/redis-adapter';
import { connect } from 'amqplib';
import jwt from 'jsonwebtoken';
import { createClient } from 'redis';
import { io as connectClient } from 'socket.io-client';
import type { Socket as ClientSocket } from 'socket.io-client';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/index.js';
import { createEventProcessor, projectServersEvent } from '../../src/consumers/event-processor.js';
import { messagingConsumer } from '../../src/consumers/messaging.consumer.js';
import { serversConsumer } from '../../src/consumers/servers.consumer.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { RabbitMQConnection } from '../../src/infra/rabbitmq/connection.js';
import { loggerFor } from '../../src/logging/logger.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { createServerMembershipLookup } from '../../src/realtime/memberships.js';
import { createRealtimeNotifier } from '../../src/realtime/notifier.js';
import { serverRoom, userRoom } from '../../src/realtime/rooms.js';
import { SOCKET_PATH, createSocketServer } from '../../src/realtime/socket-server.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// Requiere PostgreSQL (migrado), RabbitMQ y Redis reales. El servicio se arma
// como en src/index.ts (redis-adapter incluido), con exchanges, colas y key del
// adapter propios: no cruza eventos con un discordia-notifications corriendo.

const logger = loggerFor('realtime-integration');

const at = (minute: number): Date => new Date(Date.UTC(2026, 8, 1, 12, minute));

const waitFor = async <T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 5000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/** Primer evento `name` que reciba el socket, o falla por timeout. */
const nextEvent = <T>(client: ClientSocket, name: string, timeoutMs = 5000): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off(name, onEvent);
      reject(new Error(`no ${name} within ${timeoutMs} ms`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    client.once(name, onEvent);
  });

/** Registra todo lo que llegue con `name`, para afirmar que no llegó nada. */
const record = (client: ClientSocket, name: string): unknown[] => {
  const received: unknown[] = [];
  client.on(name, (payload: unknown) => received.push(payload));
  return received;
};

test('Socket.IO events against real PostgreSQL, RabbitMQ and Redis', async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const serversExchange = `test.discordia.servers.${suffix}`;
  const messagingExchange = `test.discordia.messaging.${suffix}`;
  const serversQueue = `discordia-notifications.test-rt-servers-${suffix}`;
  const messagingQueue = `discordia-notifications.test-rt-messaging-${suffix}`;

  const created = {
    events: [] as string[],
    users: [] as string[],
    servers: [] as string[],
    channels: [] as string[],
  };
  const track = <K extends keyof typeof created>(kind: K, id = randomUUID()): string => {
    created[kind].push(id);
    return id;
  };

  // --- servicio: Socket.IO con redis-adapter + HTTP + consumidores ---
  const pub = createClient({ url: config.redis.url });
  const sub = pub.duplicate();
  await Promise.all([pub.connect(), sub.connect()]);

  const io = createSocketServer({
    jwtSecret: config.jwtSecret,
    isTokenRevoked: async () => false,
    listServerIds: createServerMembershipLookup(prisma),
    logger,
    adapter: createAdapter(pub, sub, { key: `discordia-notifications-test-${suffix}` }),
  });
  const realtime = createRealtimeNotifier(io, logger);
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    realtime,
  });
  io.attach(app);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  const rabbitmq = new RabbitMQConnection(config.rabbitmq.url, logger);
  await rabbitmq.addSetup(
    serversConsumer({
      db: prisma,
      exchange: serversExchange,
      queue: serversQueue,
      logger,
      realtime,
    }),
  );
  await rabbitmq.addSetup(
    messagingConsumer({
      db: prisma,
      exchange: messagingExchange,
      queue: messagingQueue,
      logger,
      realtime,
    }),
  );
  await rabbitmq.start();
  assert.equal(rabbitmq.isConnected(), true, 'RabbitMQ must be reachable at RABBITMQ_URL');

  const publisherConnection = await connect(config.rabbitmq.url);
  const publisher = await publisherConnection.createChannel();
  const publish = (exchange: string, routingKey: string, body: Record<string, unknown>) => {
    created.events.push(body.eventId as string);
    publisher.publish(exchange, routingKey, Buffer.from(JSON.stringify(body)), {
      persistent: true,
      contentType: 'application/json',
    });
  };

  const clients: ClientSocket[] = [];
  const connectAs = async (userId: string): Promise<ClientSocket> => {
    const token = jwt.sign({ sub: userId, rol: 'user', type: 'access' }, config.jwtSecret);
    const client = connectClient(base, {
      path: SOCKET_PATH,
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    clients.push(client);
    await once(client, 'connect');
    return client;
  };

  t.after(async () => {
    for (const client of clients) client.disconnect();
    await io.close();
    await rabbitmq.close();
    for (const queue of [serversQueue, messagingQueue]) {
      await publisher.deleteQueue(queue);
      await publisher.deleteQueue(`${queue}.dlq`);
    }
    await publisher.deleteExchange(serversExchange);
    await publisher.deleteExchange(messagingExchange);
    await publisherConnection.close();
    await Promise.all([pub.close(), sub.close()]);
    await prisma.mention.deleteMany({ where: { channelId: { in: created.channels } } });
    const conversationId = { in: created.channels };
    await prisma.directInboxMessage.deleteMany({ where: { conversationId } });
    await prisma.directReadState.deleteMany({ where: { conversationId } });
    await prisma.directConversation.deleteMany({ where: { conversationId } });
    await prisma.channel.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.readState.deleteMany({
      where: {
        OR: [{ channelId: { in: created.channels } }, { userId: { in: created.users } }],
      },
    });
    await prisma.userSetting.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.serverMembership.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.serverUpdate.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  // Membresías previas a la conexión: con el mismo procesador que el consumidor.
  const processServers = createEventProcessor(prisma, projectServersEvent);
  const joinBeforeConnecting = async (serverId: string, userId: string) => {
    const eventId = track('events');
    await processServers({
      eventId,
      type: 'membership.added',
      payload: { serverId, userId, joinedAt: at(0) },
    });
  };

  const membershipEvent = (
    type: 'membership.added' | 'membership.revoked',
    serverId: string,
    userId: string,
    timestamp: Date,
  ) => {
    const payload =
      type === 'membership.added'
        ? { membershipId: randomUUID(), serverId, userId, joinedAt: timestamp.toISOString() }
        : {
            membershipId: randomUUID(),
            serverId,
            userId,
            reason: 'LEFT',
            revokedAt: timestamp.toISOString(),
          };
    publish(serversExchange, type, {
      ...payload,
      eventId: randomUUID(),
      type,
      occurredAt: timestamp.toISOString(),
      payload,
    });
  };

  const messageCreated = (
    serverId: string,
    channelId: string,
    createdAt: Date,
    { authorId = randomUUID(), mentions = [] as string[] } = {},
  ) => {
    const message = {
      eventId: randomUUID(),
      type: 'message.created',
      serverId,
      channelId,
      bucket: 202609,
      messageId: timeuuidFor(createdAt),
      authorId,
      mentions,
      content: 'nunca sale por el socket',
      edited: false,
      deleted: false,
      createdAt: createdAt.toISOString(),
      clientMsgId: randomUUID(),
    };
    publish(messagingExchange, 'message.created', message);
    return message;
  };

  /** Espera a que el socket del usuario esté (o no) en la room del servidor. */
  const waitForRoom = (userId: string, serverId: string, member: boolean) =>
    waitFor(async () => {
      const sockets = await io.in(userRoom(userId)).fetchSockets();
      return (
        sockets.length > 0 &&
        sockets.every((socket) => socket.rooms.has(serverRoom(serverId)) === member)
      );
    });

  await t.test('a member receives channel.activity and a non member does not', async () => {
    const serverId = track('servers');
    const channelId = track('channels');
    const member = track('users');
    const outsider = track('users');
    await joinBeforeConnecting(serverId, member);

    const memberSocket = await connectAs(member);
    const outsiderSocket = await connectAs(outsider);
    const leaked = record(outsiderSocket, 'channel.activity');

    const activity = nextEvent<Record<string, unknown>>(memberSocket, 'channel.activity');
    const message = messageCreated(serverId, channelId, at(1));

    assert.deepEqual(await activity, {
      serverId,
      channelId,
      lastMessageId: message.messageId,
      lastMessageAt: message.createdAt,
      authorId: message.authorId,
    });
    // Mismo emit: si el no miembro estuviera en la room ya lo habría recibido.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(leaked, []);
  });

  await t.test('server.updated reaches only that server room, once and in order', async () => {
    const serverId = track('servers');
    const otherServerId = track('servers');
    const [owner, member, otherMember, loner] = [1, 2, 3, 4].map(() => track('users'));
    await joinBeforeConnecting(serverId, owner);
    await joinBeforeConnecting(serverId, member);
    await joinBeforeConnecting(otherServerId, otherMember);

    const ownerSocket = await connectAs(owner);
    const memberSocket = await connectAs(member);
    const leaks = [await connectAs(otherMember), await connectAs(loner)].map((client) =>
      record(client, 'server.updated'),
    );
    const received = record(memberSocket, 'server.updated');

    const serverUpdated = (updatedAt: Date, name: string, eventId = randomUUID()) => {
      const payload = {
        serverId,
        name,
        iconUrl: 'https://media.test/discordia-media/server_icon/a.png',
        bannerUrl: null,
        changedFields: ['name'],
        updatedBy: owner,
        updatedAt: updatedAt.toISOString(),
      };
      publish(serversExchange, 'server.updated', {
        ...payload,
        eventId,
        type: 'server.updated',
        occurredAt: payload.updatedAt,
        payload,
      });
      return eventId;
    };
    const expected = (name: string, updatedAt: Date) => ({
      serverId,
      name,
      iconUrl: 'https://media.test/discordia-media/server_icon/a.png',
      bannerUrl: null,
      updatedAt: updatedAt.toISOString(),
    });

    const ownerUpdate = nextEvent<Record<string, unknown>>(ownerSocket, 'server.updated');
    const eventId = serverUpdated(at(10), 'Renamed');
    assert.deepEqual(await ownerUpdate, expected('Renamed', at(10)));
    await waitFor(async () => received.length === 1);
    assert.deepEqual(received, [expected('Renamed', at(10))]);

    // Reentrega del mismo eventId y un evento más viejo que llega tarde: ninguno se reemite.
    serverUpdated(at(10), 'Renamed', eventId);
    serverUpdated(at(5), 'Stale name');
    // Uno más nuevo sí, y llega detrás de los anteriores (misma cola): si alguno se
    // hubiera reemitido, estaría antes en `received`.
    serverUpdated(at(11), 'Newest');
    await waitFor(async () => received.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(received, [expected('Renamed', at(10)), expected('Newest', at(11))]);
    assert.deepEqual(
      leaks.map((events) => events.length),
      [0, 0],
    );
    assert.deepEqual(
      (await prisma.serverUpdate.findUniqueOrThrow({ where: { serverId } })).updatedAt,
      at(11),
    );
  });

  await t.test('only the mentioned user receives mention.received, with createdAt', async () => {
    const serverId = track('servers');
    const channelId = track('channels');
    const author = track('users');
    const mentioned = track('users');
    const bystander = track('users');
    for (const member of [author, mentioned, bystander]) {
      await joinBeforeConnecting(serverId, member);
    }

    const mentionedSocket = await connectAs(mentioned);
    const authorSocket = await connectAs(author);
    const bystanderSocket = await connectAs(bystander);
    const leaked = [authorSocket, bystanderSocket].map((client) =>
      record(client, 'mention.received'),
    );

    const received = nextEvent<Record<string, unknown>>(mentionedSocket, 'mention.received');
    // La auto-mención no notifica al autor.
    const message = messageCreated(serverId, channelId, at(20), {
      authorId: author,
      mentions: [mentioned, author],
    });

    assert.deepEqual(await received, {
      serverId,
      channelId,
      messageId: message.messageId,
      authorId: author,
      createdAt: message.createdAt,
      // Sin gate: todos ven el canal y el nivel default (mentions) notifica.
      notify: true,
    });
    // Mismo emit por user:{id}: si a otro le llegara, ya habría llegado.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(leaked, [[], []]);
  });

  await t.test('dm.created reaches only the recipient as dm.activity', async () => {
    // El conversationId se limpia junto a los canales al terminar.
    const conversationId = track('channels');
    const sender = track('users');
    const recipient = track('users');
    const bystander = track('users');

    const recipientSocket = await connectAs(recipient);
    const senderSocket = await connectAs(sender);
    const bystanderSocket = await connectAs(bystander);
    const senderActivity = record(senderSocket, 'dm.activity');
    const bystanderEvents = [
      record(bystanderSocket, 'dm.activity'),
      record(bystanderSocket, 'dm_read_state.updated'),
    ];

    const activity = nextEvent<Record<string, unknown>>(recipientSocket, 'dm.activity');
    // Al remitente: su propio DM le avanza el punto de lectura de la conversación.
    const senderRead = nextEvent<Record<string, unknown>>(senderSocket, 'dm_read_state.updated');
    const createdAt = at(30);
    const message = {
      eventId: randomUUID(),
      type: 'dm.created',
      conversationId,
      messageId: timeuuidFor(createdAt),
      senderId: sender,
      recipientId: recipient,
      createdAt: createdAt.toISOString(),
    };
    publish(messagingExchange, 'dm.created', message);

    assert.deepEqual(await activity, {
      conversationId,
      senderId: sender,
      messageId: message.messageId,
      createdAt: message.createdAt,
    });
    assert.deepEqual(await senderRead, {
      conversationId,
      lastReadAt: message.createdAt,
      unreadCount: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(senderActivity, []);
    assert.deepEqual(bystanderEvents, [[], []]);
  });

  await t.test('an ack reaches the other sockets of the same user', async () => {
    const userId = track('users');
    const channelId = track('channels');
    const first = await connectAs(userId);
    const second = await connectAs(userId);

    const onSecond = nextEvent(second, 'read_state.updated');
    const onFirst = nextEvent(first, 'read_state.updated');
    const ack = await fetch(`${base}/read-states/${channelId}/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: JSON.stringify({ lastMessageId: timeuuidFor(at(5)) }),
    });
    assert.equal(ack.status, 204);
    // El usuario no es miembro de ningún servidor: no hay menciones pendientes.
    const expected = { channelId, lastReadAt: at(5).toISOString(), mentionCount: 0 };
    assert.deepEqual(await onSecond, expected);
    assert.deepEqual(await onFirst, expected);

    // Un ack más viejo no retrocede: el evento lleva el valor efectivo guardado.
    const stale = nextEvent(second, 'read_state.updated');
    await fetch(`${base}/read-states/${channelId}/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: JSON.stringify({ lastMessageId: timeuuidFor(at(2)) }),
    });
    assert.deepEqual(await stale, expected);

    const allRead = nextEvent<{ readAllAt: string }>(second, 'read_state.updated');
    const before = Date.now();
    const ackAll = await fetch(`${base}/read-states/ack-all`, {
      method: 'POST',
      headers: { 'x-user-id': userId },
    });
    assert.equal(ackAll.status, 204);
    const { readAllAt } = await allRead;
    const stored = await prisma.userSetting.findUnique({ where: { userId } });
    assert.equal(readAllAt, stored?.readAllAt?.toISOString());
    assert.ok(Math.abs(new Date(readAllAt).getTime() - before) < 5000);
  });

  await t.test('membership changes move a connected socket between server rooms', async () => {
    const serverId = track('servers');
    const userId = track('users');
    const socket = await connectAs(userId);
    const activity = record(socket, 'channel.activity');

    membershipEvent('membership.added', serverId, userId, at(10));
    await waitForRoom(userId, serverId, true);

    const channelId = track('channels');
    const received = nextEvent<Record<string, unknown>>(socket, 'channel.activity');
    const message = messageCreated(serverId, channelId, at(11));
    assert.equal((await received).lastMessageId, message.messageId);

    membershipEvent('membership.revoked', serverId, userId, at(12));
    await waitForRoom(userId, serverId, false);

    const later = messageCreated(serverId, channelId, at(13));
    await waitFor(async () => {
      const row = await prisma.channel.findUnique({ where: { channelId } });
      return row?.lastMessageId === later.messageId;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(activity.length, 1);
  });
});
