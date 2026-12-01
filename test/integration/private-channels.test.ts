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
import { filterVisibleMentions } from '../../src/consumers/messaging.consumer.js';
import type { MessageCreatedEvent, ServersEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createNotificationGate } from '../../src/notification-settings/notification-gate.js';
import type { PushNotifier } from '../../src/push/notifier.js';
import { createVisibleChannelsFilter } from '../../src/read-states/visible-channels-filter.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { activeServerMembers } from '../../src/realtime/memberships.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import type { ChannelVisibility } from '../../src/visibility/channel-visibility.js';
import { spyLogger } from '../helpers/fake-io.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// H-06: un canal (o hilo) que el usuario no ve no le cuenta como sin leer, no le
// guarda menciones ni le manda channel.activity ni mention.received.
// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL).

const base = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 60_000) * 60_000;
const at = (minute: number): Date => new Date(base + minute * 60_000);

test('private channels against PostgreSQL', async (t) => {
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
  const push: PushNotifier = { publish: () => undefined, drain: async () => undefined };

  // servers falso: quién NO ve cada canal (por defecto, todos lo ven); null = caído.
  const hiddenFrom = new Map<string, Set<string>>();
  let serversDown = false;
  const canSee = (channelId: string, userId: string) => !hiddenFrom.get(channelId)?.has(userId);
  const visibility: ChannelVisibility = {
    visibleUsers: async (channelId, userIds) =>
      serversDown ? null : new Set(userIds.filter((id) => canSee(channelId, id))),
    visibleChannels: async (userId, channelIds) =>
      serversDown ? null : new Set(channelIds.filter((id) => canSee(id, userId))),
  };
  const gate = createNotificationGate({
    visibility,
    realtime,
    push,
    logger: spyLogger().logger,
    activeMembers: (serverId) => activeServerMembers(prisma, serverId),
  });
  const processMessaging = createEventProcessor(
    prisma,
    projectMessagingEvent,
    realtime,
    push,
    gate,
    filterVisibleMentions(visibility),
  );
  const processServers = createEventProcessor(prisma, projectServersEvent, realtime);

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    visibleChannels: createVisibleChannelsFilter({ visibility, logger: spyLogger().logger }),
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
  /** Un servidor con #general (todos lo ven), un canal privado que `outsider` no ve, y su hilo. */
  const community = async () => {
    const serverId = track('servers');
    const [general, secret, thread] = [track('channels'), track('channels'), track('channels')];
    const [author, insider, outsider] = [track('users'), track('users'), track('users')];
    for (const userId of [author, insider, outsider]) await join(serverId, userId);
    hiddenFrom.set(secret, new Set([outsider]));
    hiddenFrom.set(thread, new Set([outsider]));
    return { serverId, general, secret, thread, author, insider, outsider };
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
    published.length = 0;
    assert.equal(await processMessaging(event), 'applied');
    await gate.drain();
    return event;
  };

  const get = async <T>(path: string, userId: string): Promise<T> =>
    (await (await fetch(url + path, { headers: { 'x-user-id': userId } })).json()) as T;
  const unread = async (userId: string) =>
    (
      await get<{
        servers: Array<{
          serverId: string;
          channels: Array<{ channelId: string; mentionCount: number }>;
        }>;
      }>('/read-states', userId)
    ).servers;
  const history = async (userId: string) =>
    (await get<{ items: Array<{ channelId?: string }> }>('/read-states/history', userId)).items;
  /** Lo que le llegó en vivo a userId, ordenado (el gate decide cada efecto por separado). */
  const liveFor = (userId: string) =>
    published
      .flatMap((effect) => {
        if (effect.type === 'channel.activity') {
          return effect.recipients?.includes(userId) ? ['channel.activity'] : [];
        }
        return 'userId' in effect && effect.userId === userId ? [effect.type] : [];
      })
      .sort();

  await t.test(
    'without VIEW_CHANNEL: a private channel (and its thread) is not unread, lights nothing and sends nothing live',
    async () => {
      const { serverId, secret, thread, author, insider, outsider } = await community();
      // Como @everyone: messaging manda a todos los miembros.
      const everyone = [insider, outsider];

      await send(serverId, secret, author, everyone);
      assert.deepEqual(liveFor(outsider), []);
      assert.deepEqual(liveFor(insider), ['channel.activity', 'mention.received']);
      await send(serverId, thread, author, everyone);
      assert.deepEqual(liveFor(outsider), []);

      // No se le guardó ninguna mención; el servidor no aparece sin leer.
      assert.equal(await prisma.mention.count({ where: { userId: outsider } }), 0);
      assert.deepEqual(await unread(outsider), []);
      assert.deepEqual(await history(outsider), []);

      // Con permiso, sí: el canal y su hilo, con sus menciones.
      const insiderUnread = await unread(insider);
      assert.deepEqual(
        insiderUnread[0]?.channels.map((c) => [c.channelId, c.mentionCount]).sort(),
        [
          [secret, 1],
          [thread, 1],
        ].sort(),
      );
      assert.equal((await history(insider)).length, 2);
    },
  );

  await t.test('a public channel works as always for everyone', async () => {
    const { serverId, general, author, outsider } = await community();
    await send(serverId, general, author, [outsider]);
    assert.deepEqual(liveFor(outsider), ['channel.activity', 'mention.received']);
    assert.equal((await unread(outsider))[0]?.channels[0]?.mentionCount, 1);
  });

  await t.test('permissions change: the unread follows them without new messages', async () => {
    const { serverId, secret, author, outsider } = await community();
    // Mientras lo ve, el mensaje le cuenta.
    hiddenFrom.delete(secret);
    await send(serverId, secret, author);
    assert.equal((await unread(outsider))[0]?.channels[0]?.channelId, secret);

    // Le sacan VIEW_CHANNEL: deja de contar (en producción, cuando vence la caché).
    hiddenFrom.set(secret, new Set([outsider]));
    assert.deepEqual(await unread(outsider), []);

    // Se lo devuelven: vuelve a aparecer.
    hiddenFrom.delete(secret);
    assert.equal((await unread(outsider))[0]?.channels[0]?.channelId, secret);
  });

  await t.test(
    'servers down: nothing live (fail-closed), mentions kept, unread as before (fail-open)',
    async () => {
      const { serverId, secret, author, insider, outsider } = await community();
      serversDown = true;
      await send(serverId, secret, author, [insider, outsider]);
      assert.deepEqual(published, []);
      assert.equal(await prisma.mention.count({ where: { userId: insider } }), 1);
      assert.equal((await unread(insider))[0]?.channels[0]?.mentionCount, 1);
      serversDown = false;
    },
  );
});
