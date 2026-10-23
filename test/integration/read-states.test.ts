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
import type { MessageCreatedEvent, ServersEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import type { RealtimeNotifier } from '../../src/realtime/notifier.js';
import { timeuuidFor } from '../helpers/timeuuid.js';
import { assertProblemDetails } from '../helpers/problem-details.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). Los datos
// se cargan con los mismos procesadores que usan los consumidores, así el
// estado es el que produciría el flujo real de eventos. Cada caso usa usuarios,
// servidores y canales nuevos, y borra lo suyo al terminar.

const processServers = createEventProcessor(prisma, projectServersEvent);
const processMessaging = createEventProcessor(prisma, projectMessagingEvent);

const at = (minute: number): Date => new Date(Date.UTC(2026, 8, 1, 12, minute));

interface UnreadResponse {
  servers: Array<{
    serverId: string;
    channels: Array<{
      channelId: string;
      lastMessageId: string;
      lastMessageAt: string;
      mentionCount: number;
    }>;
  }>;
  directs: Array<{ conversationId: string; lastMessageAt: string; unreadCount: number }>;
}

test('read-states API against PostgreSQL', async (t) => {
  const created = {
    events: [] as string[],
    users: [] as string[],
    servers: [] as string[],
    channels: [] as string[],
  };
  const newUser = () => {
    const id = randomUUID();
    created.users.push(id);
    return id;
  };
  const newServer = () => {
    const id = randomUUID();
    created.servers.push(id);
    return id;
  };
  const newChannel = () => {
    const id = randomUUID();
    created.channels.push(id);
    return id;
  };

  const servers = async (event: ServersEvent) => {
    created.events.push(event.eventId);
    await processServers(event);
  };
  const join = (userId: string, serverId: string, joinedAt: Date) =>
    servers({
      eventId: randomUUID(),
      type: 'membership.added',
      payload: { serverId, userId, joinedAt },
    });
  const leave = (userId: string, serverId: string, revokedAt: Date) =>
    servers({
      eventId: randomUUID(),
      type: 'membership.revoked',
      payload: { serverId, userId, revokedAt },
    });
  const deleteServer = (serverId: string, deletedAt: Date) =>
    servers({ eventId: randomUUID(), type: 'server.deleted', payload: { serverId, deletedAt } });
  const deleteChannel = (serverId: string, channelId: string, deletedAt: Date) =>
    servers({
      eventId: randomUUID(),
      type: 'channel.deleted',
      payload: { serverId, channelId, deletedAt },
    });

  const suspend = (serverId: string, suspendedAt: Date) =>
    servers({
      eventId: randomUUID(),
      type: 'server.suspended',
      payload: { serverId, suspendedAt },
    });
  const reactivate = (serverId: string, reactivatedAt: Date) =>
    servers({
      eventId: randomUUID(),
      type: 'server.reactivated',
      payload: { serverId, reactivatedAt },
    });

  /** Publica (vía el procesador) un message.created y devuelve su messageId (timeuuid). */
  const message = async (
    channelId: string,
    serverId: string | null,
    createdAt: Date,
    authorId: string = randomUUID(),
    mentions: string[] = [],
  ): Promise<string> => {
    const event: MessageCreatedEvent = {
      eventId: randomUUID(),
      type: 'message.created',
      channelId,
      messageId: timeuuidFor(createdAt),
      authorId,
      createdAt,
      mentions,
      serverId,
    };
    created.events.push(event.eventId);
    await processMessaging(event);
    return event.messageId;
  };

  // read_state.updated real (con el mentionCount calculado contra PostgreSQL).
  const readStateEvents: Array<{ userId: string; payload: Record<string, unknown> }> = [];
  const realtime: RealtimeNotifier = {
    publish: () => undefined,
    channelRead: (userId, channelId, lastReadAt, mentionCount) =>
      readStateEvents.push({
        userId,
        payload: { channelId, lastReadAt: lastReadAt.toISOString(), mentionCount },
      }),
    allRead: (userId, readAllAt) =>
      readStateEvents.push({ userId, payload: { readAllAt: readAllAt.toISOString() } }),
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
    await prisma.readState.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.readState.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.userSetting.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.serverMembership.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.serverSuspension.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.channel.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.mention.deleteMany({
      where: { OR: [{ userId: { in: created.users } }, { channelId: { in: created.channels } }] },
    });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const unread = async (userId: string): Promise<UnreadResponse> => {
    const response = await fetch(`${base}/read-states`, { headers: { 'x-user-id': userId } });
    assert.equal(response.status, 200);
    return (await response.json()) as UnreadResponse;
  };
  const unreadChannelIds = async (userId: string): Promise<string[]> =>
    (await unread(userId)).servers.flatMap((server) => server.channels.map((c) => c.channelId));

  const ack = (userId: string, channelId: string, lastMessageId: string) =>
    fetch(`${base}/read-states/${channelId}/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: JSON.stringify({ lastMessageId }),
    });
  const ackAll = (userId: string) =>
    fetch(`${base}/read-states/ack-all`, { method: 'POST', headers: { 'x-user-id': userId } });

  const lastReadAt = async (userId: string, channelId: string) =>
    (
      await prisma.readState.findUnique({ where: { userId_channelId: { userId, channelId } } })
    )?.lastReadAt.toISOString();

  await t.test('a message after joined_at is unread', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    const messageId = await message(channel, server, at(5));

    assert.deepEqual(await unread(user), {
      servers: [
        {
          serverId: server,
          channels: [
            {
              channelId: channel,
              lastMessageId: messageId,
              lastMessageAt: at(5).toISOString(),
              mentionCount: 0,
            },
          ],
        },
      ],
      directs: [],
    });
  });

  await t.test('messages before joined_at count as read (you join "up to date")', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await message(channel, server, at(1));
    await message(channel, server, at(2));
    await join(user, server, at(10));

    assert.deepEqual(await unread(user), { servers: [], directs: [] });
  });

  await t.test('ack with a message after the last one marks the channel read', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    await message(channel, server, at(5));

    const response = await ack(user, channel, timeuuidFor(at(6)));

    assert.equal(response.status, 204);
    assert.deepEqual(await unreadChannelIds(user), []);
    assert.equal(await lastReadAt(user, channel), at(6).toISOString());
  });

  await t.test('ack with the last message id itself marks the channel read', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    const last = await message(channel, server, at(5));

    assert.equal((await ack(user, channel, last)).status, 204);
    assert.deepEqual(await unreadChannelIds(user), []);
  });

  await t.test('ack with a message before the last one keeps the channel unread', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    const older = await message(channel, server, at(3));
    await message(channel, server, at(7));

    assert.equal((await ack(user, channel, older)).status, 204);
    assert.deepEqual(await unreadChannelIds(user), [channel]);
    assert.equal(await lastReadAt(user, channel), at(3).toISOString());
  });

  await t.test('an ack older than the stored one never moves the marker back', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    await message(channel, server, at(8));

    await ack(user, channel, timeuuidFor(at(9)));
    assert.equal((await ack(user, channel, timeuuidFor(at(2)))).status, 204);

    assert.equal(await lastReadAt(user, channel), at(9).toISOString());
    assert.deepEqual(await unreadChannelIds(user), []);
  });

  await t.test('ack-all reads everything; a newer message is unread again', async () => {
    const user = newUser();
    const [serverA, serverB] = [newServer(), newServer()];
    const [channelA, channelB] = [newChannel(), newChannel()];
    await join(user, serverA, at(0));
    await join(user, serverB, at(0));
    await message(channelA, serverA, at(5));
    await message(channelB, serverB, at(6));
    assert.equal((await unread(user)).servers.length, 2);

    assert.equal((await ackAll(user)).status, 204);
    assert.deepEqual(await unread(user), { servers: [], directs: [] });
    const settings = await prisma.userSetting.findUnique({ where: { userId: user } });
    assert.ok(settings?.readAllAt);

    // Un segundo ack-all no retrocede read_all_at.
    await ackAll(user);
    const again = await prisma.userSetting.findUnique({ where: { userId: user } });
    assert.ok((again?.readAllAt?.getTime() ?? 0) >= settings.readAllAt.getTime());

    // read_all_at es now() de la base: un mensaje posterior vuelve a contar.
    const later = new Date(Date.now() + 5_000);
    const laterId = await message(channelB, serverB, later);
    assert.deepEqual(await unread(user), {
      servers: [
        {
          serverId: serverB,
          channels: [
            {
              channelId: channelB,
              lastMessageId: laterId,
              lastMessageAt: later.toISOString(),
              mentionCount: 0,
            },
          ],
        },
      ],
      directs: [],
    });
  });

  await t.test('the author does not see their own message as unread', async () => {
    const author = newUser();
    const reader = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(author, server, at(0));
    await join(reader, server, at(0));
    await message(channel, server, at(5), author);

    assert.deepEqual(await unreadChannelIds(author), []);
    assert.deepEqual(await unreadChannelIds(reader), [channel]);
  });

  await t.test(
    'excludes deleted channels, channels without server, left, deleted and foreign servers',
    async () => {
      const user = newUser();
      const home = newServer();
      const visible = newChannel();
      const deletedChannel = newChannel();
      const unknownServerChannel = newChannel();
      const leftServer = newServer();
      const leftChannel = newChannel();
      const deletedServer = newServer();
      const deletedServerChannel = newChannel();
      const foreignServer = newServer();
      const foreignChannel = newChannel();

      await join(user, home, at(0));
      await message(visible, home, at(5));
      await message(deletedChannel, home, at(5));
      await deleteChannel(home, deletedChannel, at(6));
      // Sin serverId (hoy messaging no lo publica): no se puede atribuir a un servidor.
      await message(unknownServerChannel, null, at(5));

      await join(user, leftServer, at(0));
      await message(leftChannel, leftServer, at(5));
      await leave(user, leftServer, at(6));

      await join(user, deletedServer, at(0));
      await message(deletedServerChannel, deletedServer, at(5));
      await deleteServer(deletedServer, at(6));

      // Servidor ajeno: nunca fue miembro.
      await join(newUser(), foreignServer, at(0));
      await message(foreignChannel, foreignServer, at(5));

      assert.deepEqual(await unreadChannelIds(user), [visible]);
    },
  );

  await t.test('unread channels of two servers are grouped per server', async () => {
    const user = newUser();
    const [low, high] = [newServer(), newServer()].sort();
    const [lowA, lowB, highA] = [newChannel(), newChannel(), newChannel()];
    await join(user, low!, at(0));
    await join(user, high!, at(0));
    const lowAId = await message(lowA, low!, at(5));
    const lowBId = await message(lowB, low!, at(9));
    const highAId = await message(highA, high!, at(7));

    // Servidores por serverId; canales por último mensaje, el más reciente primero.
    assert.deepEqual(await unread(user), {
      servers: [
        {
          serverId: low,
          channels: [
            {
              channelId: lowB,
              lastMessageId: lowBId,
              lastMessageAt: at(9).toISOString(),
              mentionCount: 0,
            },
            {
              channelId: lowA,
              lastMessageId: lowAId,
              lastMessageAt: at(5).toISOString(),
              mentionCount: 0,
            },
          ],
        },
        {
          serverId: high,
          channels: [
            {
              channelId: highA,
              lastMessageId: highAId,
              lastMessageAt: at(7).toISOString(),
              mentionCount: 0,
            },
          ],
        },
      ],
      directs: [],
    });
  });

  await t.test(
    'a suspended server disappears from read-states and comes back intact when reactivated',
    async () => {
      const user = newUser();
      const suspended = newServer();
      const other = newServer();
      const suspendedChannel = newChannel();
      const otherChannel = newChannel();
      await join(user, suspended, at(0));
      await join(user, other, at(0));
      await message(suspendedChannel, suspended, at(5));
      await message(otherChannel, other, at(5));

      await suspend(suspended, at(10));
      // Solo desaparece el servidor suspendido; el otro sigue igual.
      assert.deepEqual(await unreadChannelIds(user), [otherChannel]);
      // La membresía no se tocó: suspender no es expulsar.
      const membership = await prisma.serverMembership.findUnique({
        where: { userId_serverId: { userId: user, serverId: suspended } },
      });
      assert.equal(membership?.leftAt, null);

      await reactivate(suspended, at(20));
      // Un server.suspended más viejo que llega tarde no lo vuelve a suspender.
      await suspend(suspended, at(15));
      assert.deepEqual(
        (await unreadChannelIds(user)).sort(),
        [otherChannel, suspendedChannel].sort(),
      );
      const state = await prisma.serverSuspension.findUnique({ where: { serverId: suspended } });
      assert.equal(state?.suspended, false);
      assert.equal(state?.occurredAt.toISOString(), at(20).toISOString());
    },
  );

  /** mentionCount de cada canal sin leer del usuario. */
  const mentionCounts = async (userId: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await unread(userId)).servers.flatMap((server) =>
        server.channels.map((c) => [c.channelId, c.mentionCount]),
      ),
    );
  const lastReadStateEvent = (userId: string) =>
    readStateEvents.filter((event) => event.userId === userId).at(-1)?.payload;

  await t.test('mentionCount is 0 for unread channels without mentions', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    await message(channel, server, at(5), undefined, [newUser()]);

    assert.deepEqual(await mentionCounts(user), { [channel]: 0 });
  });

  await t.test(
    'counts only mentions after the read point; a partial ack leaves the rest',
    async () => {
      const user = newUser();
      const server = newServer();
      const channel = newChannel();
      await join(user, server, at(0));
      const first = await message(channel, server, at(1), undefined, [user]);
      await message(channel, server, at(2), undefined, [user]);
      const third = await message(channel, server, at(3), undefined, [user]);
      await message(channel, server, at(4));

      assert.deepEqual(await mentionCounts(user), { [channel]: 3 });

      // Ack hasta el primer mensaje: quedan las menciones de at(2) y at(3).
      assert.equal((await ack(user, channel, first)).status, 204);
      assert.deepEqual(await mentionCounts(user), { [channel]: 2 });
      assert.deepEqual(lastReadStateEvent(user), {
        channelId: channel,
        lastReadAt: at(1).toISOString(),
        mentionCount: 2,
      });

      // Ack hasta at(3): ninguna mención pendiente, pero el canal sigue sin leer (at(4)).
      assert.equal((await ack(user, channel, third)).status, 204);
      assert.deepEqual(await mentionCounts(user), { [channel]: 0 });
      assert.equal(lastReadStateEvent(user)?.mentionCount, 0);
    },
  );

  await t.test('an ack that reads the whole channel reports mentionCount 0', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    const last = await message(channel, server, at(1), undefined, [user]);

    assert.equal((await ack(user, channel, last)).status, 204);

    assert.deepEqual(await unread(user), { servers: [], directs: [] });
    assert.deepEqual(lastReadStateEvent(user), {
      channelId: channel,
      lastReadAt: at(1).toISOString(),
      mentionCount: 0,
    });
  });

  await t.test('ack-all reads every mention; only later ones count again', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    await message(channel, server, at(1), undefined, [user]);

    assert.equal((await ackAll(user)).status, 204);
    assert.deepEqual(await unread(user), { servers: [], directs: [] });
    assert.deepEqual(Object.keys(lastReadStateEvent(user) ?? {}), ['readAllAt']);

    // Posterior al read_all_at (now()): un mensaje "del futuro" vuelve a contar.
    const future = new Date(Date.now() + 60_000);
    await message(channel, server, future, undefined, [user]);
    assert.deepEqual(await mentionCounts(user), { [channel]: 1 });
  });

  await t.test('mentions before joined_at do not count after rejoining', async () => {
    const user = newUser();
    const server = newServer();
    const channel = newChannel();
    await join(user, server, at(0));
    await message(channel, server, at(1), undefined, [user]);
    await leave(user, server, at(2));
    await join(user, server, at(5));
    await message(channel, server, at(6));

    assert.deepEqual(await mentionCounts(user), { [channel]: 0 });
  });

  await t.test('mentions of deleted channels and servers are not counted', async () => {
    const user = newUser();
    const home = newServer();
    const deletedChannel = newChannel();
    const goneServer = newServer();
    const goneChannel = newChannel();
    await join(user, home, at(0));
    await join(user, goneServer, at(0));
    await message(deletedChannel, home, at(1), undefined, [user]);
    await message(goneChannel, goneServer, at(1), undefined, [user]);
    await deleteChannel(home, deletedChannel, at(2));
    await deleteServer(goneServer, at(2));

    assert.deepEqual(await unread(user), { servers: [], directs: [] });
    assert.deepEqual(await mentionCounts(user), {});
  });

  await t.test('ack with a timeuuid from the future stores now()', async () => {
    const user = newUser();
    const channel = newChannel();

    const before = Date.now();
    const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    assert.equal((await ack(user, channel, timeuuidFor(future))).status, 204);
    const after = Date.now();

    const stored = await prisma.readState.findUnique({
      where: { userId_channelId: { userId: user, channelId: channel } },
    });
    const storedMs = stored?.lastReadAt.getTime() ?? 0;
    // Tolerancia de 1 s por la diferencia de reloj entre el proceso y la base.
    assert.ok(
      storedMs >= before - 1000 && storedMs <= after + 1000,
      stored?.lastReadAt.toISOString(),
    );
    assert.ok(storedMs < future.getTime());
  });

  await t.test('rejects missing identity and invalid channelId or lastMessageId', async () => {
    const channel = newChannel();
    await assertProblemDetails(await fetch(`${base}/read-states`), { status: 401 });
    await assertProblemDetails(await ackAll(''), { status: 401 });
    await assertProblemDetails(await ack(newUser(), 'general', timeuuidFor(at(0))), {
      status: 400,
      detail: 'channelId must be a UUID',
    });
    await assertProblemDetails(await ack(newUser(), channel, randomUUID()), {
      status: 400,
      detail: 'lastMessageId must be a version 1 UUID (timeuuid)',
    });
    assert.equal(await prisma.readState.count({ where: { channelId: channel } }), 0);
  });
});
