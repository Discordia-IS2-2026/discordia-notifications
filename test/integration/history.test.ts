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
import type { ServersEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { timeuuidFor } from '../helpers/timeuuid.js';
import { assertProblemDetails } from '../helpers/problem-details.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). Los datos se
// cargan con los mismos procesadores que usan los consumidores. Las fechas son
// relativas a ahora porque el historial tiene una ventana de días.

const HISTORY_DAYS = 7;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const base = Date.now() - 2 * DAY;
/** Hace `days` días, más `minute` minutos (para ordenar dentro de un caso). */
const at = (minute: number, days = 0): Date => new Date(base - days * DAY + minute * MINUTE);

interface HistoryItem {
  id: string;
  type: 'mention' | 'dm';
  createdAt: string;
  read: boolean;
  [key: string]: unknown;
}
interface HistoryResponse {
  items: HistoryItem[];
  nextCursor: string | null;
}

test('notification history against PostgreSQL', async (t) => {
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

  const processServers = createEventProcessor(prisma, projectServersEvent);
  const processMessaging = createEventProcessor(prisma, projectMessagingEvent);

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    history: { days: HISTORY_DAYS },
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
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: created.servers } } });
    const conversationId = { in: created.conversations };
    await prisma.directInboxMessage.deleteMany({ where: { conversationId } });
    await prisma.directReadState.deleteMany({ where: { conversationId } });
    await prisma.directConversation.deleteMany({ where: { conversationId } });
    await prisma.userSetting.deleteMany({ where: { userId } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const servers = async (event: ServersEvent) => {
    created.events.push(event.eventId);
    await processServers(event);
  };
  /** Un servidor con un canal, y el usuario como miembro desde hace 30 días. */
  const serverWith = async (userId: string) => {
    const [serverId, channelId] = [track('servers'), track('channels')];
    await servers({
      eventId: randomUUID(),
      type: 'membership.added',
      payload: { serverId, userId, joinedAt: at(0, 30) },
    });
    return { serverId, channelId };
  };
  /** Mención a `userId` en el canal; devuelve el messageId. */
  const mention = async (
    userId: string,
    { serverId, channelId }: { serverId: string; channelId: string },
    createdAt: Date,
    messageId = timeuuidFor(createdAt),
    authorId: string = randomUUID(),
  ) => {
    const eventId = randomUUID();
    created.events.push(eventId);
    await processMessaging({
      eventId,
      type: 'message.created',
      channelId,
      messageId,
      authorId,
      createdAt,
      mentions: [userId],
      serverId,
    });
    return messageId;
  };
  /** DM de `senderId` a `recipientId`; devuelve el messageId. */
  const dm = async (
    conversationId: string,
    senderId: string,
    recipientId: string,
    createdAt: Date,
    messageId = timeuuidFor(createdAt),
  ) => {
    const eventId = randomUUID();
    created.events.push(eventId);
    await processMessaging({
      eventId,
      type: 'dm.created',
      conversationId,
      messageId,
      senderId,
      recipientId,
      createdAt,
    });
    return messageId;
  };

  const history = async (userId: string, query = ''): Promise<HistoryResponse> => {
    const response = await fetch(`${url}/read-states/history${query}`, {
      headers: { 'x-user-id': userId },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return (await response.json()) as HistoryResponse;
  };
  /** Todas las páginas con `limit`, verificando que cada una tenga a lo sumo limit ítems. */
  const allPages = async (userId: string, limit: number) => {
    const items: HistoryItem[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = `?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await history(userId, query);
      assert.ok(page.items.length <= limit);
      items.push(...page.items);
      cursor = page.nextCursor;
      pages += 1;
      assert.ok(pages < 50, 'pagination must end');
    } while (cursor);
    return { items, pages };
  };
  const post = (userId: string, path: string, body?: unknown) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  await t.test('an empty history has no items and no next cursor', async () => {
    assert.deepEqual(await history(track('users')), { items: [], nextCursor: null });
  });

  await t.test('mentions and DMs are merged from newest to oldest, without content', async () => {
    const [ana, bruno] = [track('users'), track('users')];
    const channel = await serverWith(ana);
    const conversation = track('conversations');

    const m1 = await mention(ana, channel, at(1), undefined, bruno);
    const d2 = await dm(conversation, bruno, ana, at(2));
    const m3 = await mention(ana, channel, at(3), undefined, bruno);
    // Lo que Ana mandó no aparece en su historial.
    await dm(conversation, ana, bruno, at(4));

    const { items, nextCursor } = await history(ana);

    assert.equal(nextCursor, null);
    assert.deepEqual(items, [
      {
        id: `mention:${m3}`,
        type: 'mention',
        createdAt: at(3).toISOString(),
        read: false,
        serverId: channel.serverId,
        channelId: channel.channelId,
        messageId: m3,
        authorId: bruno,
      },
      {
        id: `dm:${d2}`,
        type: 'dm',
        // Su propio DM (minuto 4) le avanzó el punto de lectura: leído.
        createdAt: at(2).toISOString(),
        read: true,
        conversationId: conversation,
        messageId: d2,
        senderId: bruno,
      },
      {
        id: `mention:${m1}`,
        type: 'mention',
        createdAt: at(1).toISOString(),
        read: false,
        serverId: channel.serverId,
        channelId: channel.channelId,
        messageId: m1,
        authorId: bruno,
      },
    ]);
  });

  await t.test('pagination never repeats nor skips, including ties in createdAt', async () => {
    const [ana, bruno] = [track('users'), track('users')];
    const channel = await serverWith(ana);
    const conversation = track('conversations');
    // Cinco momentos; en cada uno, dos menciones y dos DMs con el mismo createdAt.
    for (let minute = 1; minute <= 5; minute += 1) {
      const sameTime = at(minute);
      await mention(ana, channel, sameTime);
      await mention(ana, channel, sameTime, timeuuidFor(sameTime, 1));
      await dm(conversation, bruno, ana, sameTime);
      await dm(conversation, bruno, ana, sameTime, timeuuidFor(sameTime, 1));
    }

    const full = await history(ana, '?limit=50');
    assert.equal(full.items.length, 20);
    assert.equal(full.nextCursor, null);
    const ids = full.items.map((item) => item.id);
    assert.equal(new Set(ids).size, 20);
    // Más nuevo primero; en un empate, menciones antes que DMs.
    for (let i = 1; i < full.items.length; i += 1) {
      const [previous, current] = [full.items[i - 1]!, full.items[i]!];
      assert.ok(previous.createdAt >= current.createdAt);
      if (previous.createdAt === current.createdAt && previous.type !== current.type) {
        assert.equal(previous.type, 'mention');
      }
    }

    for (const limit of [1, 3, 4, 7]) {
      const { items, pages } = await allPages(ana, limit);
      assert.deepEqual(
        items.map((item) => item.id),
        ids,
        `limit ${limit}`,
      );
      assert.equal(pages, Math.ceil(20 / limit), `limit ${limit}`);
    }

    // Sin pedir limit: 20 por página.
    assert.equal((await history(ana)).items.length, 20);
  });

  await t.test('`read` follows the read point: channel and DM acks, then ack-all', async () => {
    const [ana, bruno] = [track('users'), track('users')];
    const channel = await serverWith(ana);
    const conversation = track('conversations');
    const m1 = await mention(ana, channel, at(1));
    const m2 = await mention(ana, channel, at(3));
    const d1 = await dm(conversation, bruno, ana, at(2));
    const d2 = await dm(conversation, bruno, ana, at(4));
    const readById = async () =>
      Object.fromEntries((await history(ana)).items.map((item) => [item.id, item.read]));

    assert.deepEqual(await readById(), {
      [`mention:${m1}`]: false,
      [`mention:${m2}`]: false,
      [`dm:${d1}`]: false,
      [`dm:${d2}`]: false,
    });

    // Ack del canal hasta m1 y de la conversación hasta d1.
    assert.equal(
      (await post(ana, `/read-states/${channel.channelId}/ack`, { lastMessageId: m1 })).status,
      204,
    );
    assert.equal(
      (await post(ana, `/read-states/directs/${conversation}/ack`, { lastMessageId: d1 })).status,
      204,
    );
    assert.deepEqual(await readById(), {
      [`mention:${m1}`]: true,
      [`mention:${m2}`]: false,
      [`dm:${d1}`]: true,
      [`dm:${d2}`]: false,
    });

    // Ack-all: todo lo anterior queda leído; lo que llega después, no.
    assert.equal((await post(ana, '/read-states/ack-all')).status, 204);
    const later = new Date(Date.now() + 1000);
    const d3 = await dm(conversation, bruno, ana, later);
    const after = await readById();
    assert.equal(after[`dm:${d3}`], false);
    for (const id of [`mention:${m1}`, `mention:${m2}`, `dm:${d1}`, `dm:${d2}`]) {
      assert.equal(after[id], true, id);
    }
  });

  await t.test('only the last NOTIFICATION_HISTORY_DAYS days are listed', async () => {
    const [ana, bruno] = [track('users'), track('users')];
    const channel = await serverWith(ana);
    const conversation = track('conversations');
    // at(m, d) es hace 2 + d días: 6 días (adentro), 8 y 9 días (afuera de los 7).
    const inside = await mention(ana, channel, at(1, HISTORY_DAYS - 2 - 1));
    await mention(ana, channel, at(0, HISTORY_DAYS - 2 + 1));
    await dm(conversation, bruno, ana, at(0, HISTORY_DAYS));

    assert.deepEqual(
      (await history(ana)).items.map((item) => item.id),
      [`mention:${inside}`],
    );
  });

  await t.test('deleted channels, deleted servers and revoked memberships drop out', async () => {
    const ana = track('users');
    const [deletedChannel, deletedServer, revoked, kept] = [
      await serverWith(ana),
      await serverWith(ana),
      await serverWith(ana),
      await serverWith(ana),
    ];
    await mention(ana, deletedChannel, at(1));
    await mention(ana, deletedServer, at(2));
    await mention(ana, revoked, at(3));
    const keptId = await mention(ana, kept, at(4));
    assert.equal((await history(ana)).items.length, 4);

    await servers({
      eventId: randomUUID(),
      type: 'channel.deleted',
      payload: {
        serverId: deletedChannel.serverId,
        channelId: deletedChannel.channelId,
        deletedAt: at(5),
      },
    });
    await servers({
      eventId: randomUUID(),
      type: 'server.deleted',
      payload: { serverId: deletedServer.serverId, deletedAt: at(5) },
    });
    await servers({
      eventId: randomUUID(),
      type: 'membership.revoked',
      payload: { serverId: revoked.serverId, userId: ana, revokedAt: at(5) },
    });

    assert.deepEqual(
      (await history(ana)).items.map((item) => item.id),
      [`mention:${keptId}`],
    );
  });

  await t.test('DMs of conversations the user is not part of never show up', async () => {
    const [ana, bruno, carla] = [track('users'), track('users'), track('users')];
    const own = track('conversations');
    const foreign = track('conversations');
    const mine = await dm(own, bruno, ana, at(1));
    await dm(foreign, bruno, carla, at(2));
    // Una fila inconsistente a nombre de Ana en una conversación ajena (la
    // proyección no la crearía): el filtro de participante la descarta igual.
    await prisma.directInboxMessage.create({
      data: {
        recipientId: ana,
        messageId: timeuuidFor(at(3)),
        conversationId: foreign,
        senderId: bruno,
        createdAt: at(3),
      },
    });

    assert.deepEqual(
      (await history(ana)).items.map((item) => item.id),
      [`dm:${mine}`],
    );
  });

  await t.test('an invalid limit or cursor is a 400', async () => {
    const ana = track('users');
    for (const query of ['?limit=0', '?limit=51', '?limit=abc', '?cursor=', '?cursor=nope']) {
      await assertProblemDetails(
        await fetch(`${url}/read-states/history${query}`, { headers: { 'x-user-id': ana } }),
        { status: 400 },
      );
    }
  });
});
