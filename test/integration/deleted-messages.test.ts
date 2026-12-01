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
import type {
  MessageCreatedEvent,
  MessageDeletedEvent,
  ServersEvent,
} from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// H-11: un message.deleted saca sus menciones del historial y de los contadores.
// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL).

const base = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 60_000) * 60_000;
const at = (minute: number): Date => new Date(base + minute * 60_000);

test('message.deleted against PostgreSQL', async (t) => {
  const created = {
    users: [] as string[],
    servers: [] as string[],
    channels: [] as string[],
    events: [] as string[],
  };
  const track = <K extends keyof typeof created>(kind: K) => {
    const id = randomUUID();
    created[kind].push(id);
    return id;
  };

  const published: RealtimeEffect[] = [];
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    publish: (effects) => {
      published.push(...effects);
    },
  };
  const processMessaging = createEventProcessor(prisma, projectMessagingEvent, realtime);
  const processServers = createEventProcessor(prisma, projectServersEvent, realtime);

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      app.close((error) => (error ? reject(error) : resolve())),
    );
    const userId = { in: created.users };
    await prisma.mention.deleteMany({ where: { userId } });
    await prisma.readState.deleteMany({ where: { userId } });
    await prisma.serverMembership.deleteMany({ where: { userId } });
    await prisma.deletedMessage.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.channel.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const join = (serverId: string, userId: string) => {
    const event: ServersEvent = {
      eventId: randomUUID(),
      type: 'membership.added',
      payload: { serverId, userId, joinedAt: at(0) },
    };
    created.events.push(event.eventId);
    return processServers(event);
  };
  const community = async (members: number) => {
    const serverId = track('servers');
    const channelId = track('channels');
    const users = Array.from({ length: members }, () => track('users'));
    for (const userId of users) await join(serverId, userId);
    return { serverId, channelId, users };
  };

  let minute = 1;
  const send = async (
    serverId: string,
    channelId: string,
    authorId: string,
    mentions: string[] = [],
  ) => {
    minute += 1;
    const event: MessageCreatedEvent = {
      eventId: randomUUID(),
      type: 'message.created',
      channelId,
      messageId: timeuuidFor(at(minute)),
      authorId,
      createdAt: at(minute),
      mentions,
      serverId,
    };
    created.events.push(event.eventId);
    return event;
  };
  const created_ = async (event: MessageCreatedEvent) => {
    published.length = 0;
    assert.equal(await processMessaging(event), 'applied');
  };
  const deletedEvent = (message: MessageCreatedEvent): MessageDeletedEvent => {
    const event: MessageDeletedEvent = {
      eventId: randomUUID(),
      type: 'message.deleted',
      channelId: message.channelId,
      messageId: message.messageId,
      serverId: message.serverId,
    };
    created.events.push(event.eventId);
    return event;
  };
  const remove = async (event: MessageDeletedEvent) => {
    published.length = 0;
    return processMessaging(event);
  };

  const get = async <T>(path: string, userId: string): Promise<T> =>
    (await (await fetch(url + path, { headers: { 'x-user-id': userId } })).json()) as T;
  const mentionCount = async (userId: string, channelId: string) =>
    (
      await get<{
        servers: Array<{ channels: Array<{ channelId: string; mentionCount: number }> }>;
      }>('/read-states', userId)
    ).servers
      .flatMap((server) => server.channels)
      .find((channel) => channel.channelId === channelId)?.mentionCount ?? 0;
  const historyIds = async (userId: string) =>
    (await get<{ items: Array<{ messageId: string }> }>('/read-states/history', userId)).items.map(
      (item) => item.messageId,
    );
  const readStateFor = (userId: string) =>
    published.filter(
      (effect): effect is Extract<RealtimeEffect, { type: 'channel.read_state' }> =>
        effect.type === 'channel.read_state' && effect.userId === userId,
    );

  await t.test(
    'mention then delete: gone from the history and the counter drops, for every mentioned user',
    async () => {
      const { serverId, channelId, users } = await community(3);
      const [author, ana, bruno] = users as [string, string, string];
      const kept = await send(serverId, channelId, author, [ana]);
      await created_(kept);
      // Como @everyone: el mensaje llega con los mencionados ya expandidos.
      const doomed = await send(serverId, channelId, author, [ana, bruno]);
      await created_(doomed);
      assert.equal(await mentionCount(ana, channelId), 2);
      assert.equal(await mentionCount(bruno, channelId), 1);

      assert.equal(await remove(deletedEvent(doomed)), 'applied');

      assert.equal(await mentionCount(ana, channelId), 1);
      assert.equal(await mentionCount(bruno, channelId), 0);
      assert.deepEqual(await historyIds(ana), [kept.messageId]);
      assert.deepEqual(await historyIds(bruno), []);
      // En vivo: read_state.updated con el contador nuevo, sin mover el punto de lectura.
      assert.deepEqual(
        readStateFor(ana).map(({ channelId: id, mentionCount: count }) => ({ id, count })),
        [{ id: channelId, count: 1 }],
      );
      assert.equal(readStateFor(bruno)[0]?.mentionCount, 0);
      assert.equal(readStateFor(bruno)[0]?.lastReadAt.getTime(), at(0).getTime());
      assert.deepEqual(readStateFor(author), []);
    },
  );

  await t.test('deleting a message without mentions changes nothing', async () => {
    const { serverId, channelId, users } = await community(2);
    const [author, ana] = users as [string, string];
    const mention = await send(serverId, channelId, author, [ana]);
    await created_(mention);
    const plain = await send(serverId, channelId, author);
    await created_(plain);

    await remove(deletedEvent(plain));

    assert.equal(await mentionCount(ana, channelId), 1);
    assert.deepEqual(await historyIds(ana), [mention.messageId]);
    assert.deepEqual(published, []);
  });

  await t.test('a repeated message.deleted is a duplicate and emits nothing', async () => {
    const { serverId, channelId, users } = await community(2);
    const [author, ana] = users as [string, string];
    const message = await send(serverId, channelId, author, [ana]);
    await created_(message);
    const event = deletedEvent(message);

    assert.equal(await remove(event), 'applied');
    assert.equal(await remove(event), 'duplicate');
    assert.deepEqual(published, []);
    // Otro eventId del mismo borrado tampoco cambia nada: no cambió filas, "ignored".
    assert.equal(await remove(deletedEvent(message)), 'ignored');
    assert.deepEqual(published, []);
    assert.equal(await mentionCount(ana, channelId), 0);
  });

  await t.test(
    'a message.created applied after its message.deleted keeps no mentions',
    async () => {
      const { serverId, channelId, users } = await community(2);
      const [author, ana] = users as [string, string];
      const message = await send(serverId, channelId, author, [ana]);

      await remove(deletedEvent(message));
      await created_(message);

      assert.equal(await mentionCount(ana, channelId), 0);
      assert.deepEqual(await historyIds(ana), []);
      assert.equal(
        published.some((effect) => effect.type === 'mention.received'),
        false,
      );
    },
  );

  await t.test(
    'an already read mention leaves the history, without a read_state.updated',
    async () => {
      const { serverId, channelId, users } = await community(2);
      const [author, ana] = users as [string, string];
      const message = await send(serverId, channelId, author, [ana]);
      await created_(message);
      // Ana lo leyó: su punto de lectura pasa la mención.
      await fetch(`${url}/read-states/${channelId}/ack`, {
        method: 'POST',
        headers: { 'x-user-id': ana, 'content-type': 'application/json' },
        body: JSON.stringify({ lastMessageId: message.messageId }),
      });

      await remove(deletedEvent(message));

      assert.deepEqual(await historyIds(ana), []);
      assert.deepEqual(readStateFor(ana), []);
    },
  );

  await t.test('works the same in a thread (a channel of its own)', async () => {
    const { serverId, users } = await community(2);
    const [author, ana] = users as [string, string];
    const thread = track('channels');
    const message = await send(serverId, thread, author, [ana]);
    await created_(message);
    assert.equal(await mentionCount(ana, thread), 1);

    await remove(deletedEvent(message));

    assert.equal(await mentionCount(ana, thread), 0);
    assert.equal(readStateFor(ana)[0]?.channelId, thread);
  });
});
