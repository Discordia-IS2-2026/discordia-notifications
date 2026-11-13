import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createEventProcessor,
  projectMessagingEvent,
  projectServersEvent,
} from '../../src/consumers/event-processor.js';
import type {
  ChannelDeletedEvent,
  MembershipAddedEvent,
  MembershipRevokedEvent,
  MessageCreatedEvent,
  ServerDeletedEvent,
  ServerSuspendedEvent,
  ServerUpdatedEvent,
} from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). Cada test
// usa ids nuevos y borra sus filas al terminar.

const processServers = createEventProcessor(prisma, projectServersEvent);
const processMessaging = createEventProcessor(prisma, projectMessagingEvent);

const at = (minute: number): Date => new Date(Date.UTC(2026, 8, 30, 12, minute));

const added = (serverId: string, userId: string, joinedAt: Date): MembershipAddedEvent => ({
  eventId: randomUUID(),
  type: 'membership.added',
  payload: { serverId, userId, joinedAt },
});

const revoked = (serverId: string, userId: string, revokedAt: Date): MembershipRevokedEvent => ({
  eventId: randomUUID(),
  type: 'membership.revoked',
  payload: { serverId, userId, revokedAt },
});

const serverDeleted = (serverId: string, deletedAt: Date): ServerDeletedEvent => ({
  eventId: randomUUID(),
  type: 'server.deleted',
  payload: { serverId, deletedAt },
});

const channelDeleted = (
  serverId: string,
  channelId: string,
  deletedAt: Date,
): ChannelDeletedEvent => ({
  eventId: randomUUID(),
  type: 'channel.deleted',
  payload: { serverId, channelId, deletedAt },
});

const messageCreated = (
  channelId: string,
  createdAt: Date,
  overrides: Partial<MessageCreatedEvent> = {},
): MessageCreatedEvent => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId,
  messageId: randomUUID(),
  authorId: randomUUID(),
  createdAt,
  mentions: [],
  ...overrides,
});

/** Ids creados por un test, para limpiar solo lo suyo. */
const fixture = () => {
  const ids = { servers: [] as string[], channels: [] as string[], users: [] as string[] };
  const server = () => {
    const id = randomUUID();
    ids.servers.push(id);
    return id;
  };
  const channel = () => {
    const id = randomUUID();
    ids.channels.push(id);
    return id;
  };
  const user = () => {
    const id = randomUUID();
    ids.users.push(id);
    return id;
  };
  const cleanup = async () => {
    await prisma.serverMembership.deleteMany({ where: { serverId: { in: ids.servers } } });
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: ids.servers } } });
    await prisma.serverSuspension.deleteMany({ where: { serverId: { in: ids.servers } } });
    await prisma.serverUpdate.deleteMany({ where: { serverId: { in: ids.servers } } });
    await prisma.channel.deleteMany({ where: { channelId: { in: ids.channels } } });
    await prisma.readState.deleteMany({ where: { channelId: { in: ids.channels } } });
    await prisma.mention.deleteMany({
      where: { OR: [{ userId: { in: ids.users } }, { channelId: { in: ids.channels } }] },
    });
  };
  return { server, channel, user, cleanup };
};

const membership = (serverId: string, userId: string) =>
  prisma.serverMembership.findUnique({ where: { userId_serverId: { userId, serverId } } });

const channelRow = (channelId: string) => prisma.channel.findUnique({ where: { channelId } });

test('projections against PostgreSQL', async (t) => {
  const processedEventIds: string[] = [];
  const trackServers = async (event: Parameters<typeof processServers>[0]) => {
    processedEventIds.push(event.eventId);
    return processServers(event);
  };
  const trackMessaging = async (event: MessageCreatedEvent) => {
    processedEventIds.push(event.eventId);
    return processMessaging(event);
  };
  t.after(async () => {
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: processedEventIds } } });
    await disconnectPrisma();
  });

  await t.test('a duplicate event changes nothing', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const userId = f.user();
    const event = added(serverId, userId, at(0));

    assert.equal(await trackServers(event), 'applied');
    const before = await membership(serverId, userId);

    // Misma entrega repetida, incluso con otro contenido: el eventId manda.
    const redelivery: MembershipAddedEvent = {
      ...event,
      payload: { ...event.payload, joinedAt: at(30) },
    };
    assert.equal(await trackServers(redelivery), 'duplicate');
    assert.deepEqual(await membership(serverId, userId), before);
    assert.equal(before?.joinedAt?.toISOString(), at(0).toISOString());
  });

  await t.test('added and then revoked closes the membership', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const userId = f.user();

    assert.equal(await trackServers(added(serverId, userId, at(0))), 'applied');
    assert.equal((await membership(serverId, userId))?.leftAt, null);
    assert.equal(await trackServers(revoked(serverId, userId, at(10))), 'applied');

    const row = await membership(serverId, userId);
    assert.equal(row?.joinedAt?.toISOString(), at(0).toISOString());
    assert.equal(row?.leftAt?.toISOString(), at(10).toISOString());
    assert.equal(row?.occurredAt.toISOString(), at(10).toISOString());
  });

  await t.test('an older added arriving after revoked does not reopen it', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const userId = f.user();

    await trackServers(added(serverId, userId, at(0)));
    await trackServers(revoked(serverId, userId, at(10)));
    // Un added reentregado tarde (reintento del outbox), anterior al revoked.
    assert.equal(await trackServers(added(serverId, userId, at(5))), 'ignored');

    const row = await membership(serverId, userId);
    assert.equal(row?.leftAt?.toISOString(), at(10).toISOString());
    assert.equal(row?.joinedAt?.toISOString(), at(0).toISOString());

    // Volver a unirse de verdad (un added más nuevo) sí la reabre.
    assert.equal(await trackServers(added(serverId, userId, at(20))), 'applied');
    assert.equal((await membership(serverId, userId))?.leftAt, null);
  });

  await t.test(
    'a revoked that arrives before its added leaves the membership closed',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const serverId = f.server();
      const userId = f.user();

      assert.equal(await trackServers(revoked(serverId, userId, at(10))), 'applied');
      let row = await membership(serverId, userId);
      assert.equal(row?.joinedAt, null);
      assert.equal(row?.leftAt?.toISOString(), at(10).toISOString());

      assert.equal(await trackServers(added(serverId, userId, at(0))), 'ignored');
      row = await membership(serverId, userId);
      assert.equal(row?.joinedAt, null);
      assert.equal(row?.leftAt?.toISOString(), at(10).toISOString());
    },
  );

  await t.test('an added for a server already in deleted_servers does nothing', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const userId = f.user();

    await trackServers(serverDeleted(serverId, at(10)));
    // Incluso con joinedAt posterior al borrado: el servidor ya no existe.
    assert.equal(await trackServers(added(serverId, userId, at(20))), 'ignored');
    assert.equal(await membership(serverId, userId), null);
  });

  await t.test('server.deleted closes open memberships and marks its channels', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const [open1, open2, alreadyLeft] = [f.user(), f.user(), f.user()];
    const [live, alreadyDeleted] = [f.channel(), f.channel()];
    const otherServer = f.server();
    const otherMember = f.user();

    await trackServers(added(serverId, open1, at(0)));
    await trackServers(added(serverId, open2, at(1)));
    await trackServers(added(serverId, alreadyLeft, at(2)));
    await trackServers(revoked(serverId, alreadyLeft, at(3)));
    await trackServers(added(otherServer, otherMember, at(0)));
    await trackMessaging(messageCreated(live, at(4), { serverId }));
    await trackServers(channelDeleted(serverId, alreadyDeleted, at(5)));

    assert.equal(await trackServers(serverDeleted(serverId, at(10))), 'applied');

    const deletedRow = await prisma.deletedServer.findUnique({ where: { serverId } });
    assert.equal(deletedRow?.deletedAt.toISOString(), at(10).toISOString());
    assert.equal((await membership(serverId, open1))?.leftAt?.toISOString(), at(10).toISOString());
    assert.equal((await membership(serverId, open2))?.leftAt?.toISOString(), at(10).toISOString());
    assert.equal(
      (await membership(serverId, alreadyLeft))?.leftAt?.toISOString(),
      at(3).toISOString(),
    );
    assert.equal((await membership(otherServer, otherMember))?.leftAt, null);
    assert.equal((await channelRow(live))?.deletedAt?.toISOString(), at(10).toISOString());
    assert.equal((await channelRow(alreadyDeleted))?.deletedAt?.toISOString(), at(5).toISOString());

    // Un segundo server.deleted (otro eventId) no cambia nada: el primero manda.
    assert.equal(await trackServers(serverDeleted(serverId, at(20))), 'ignored');
    const again = await prisma.deletedServer.findUnique({ where: { serverId } });
    assert.equal(again?.deletedAt.toISOString(), at(10).toISOString());
  });

  await t.test(
    'deleting a server leaves only tombstones: no read states, pointers or suspension',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const serverId = f.server();
      const otherServer = f.server();
      const [c1, c2, other] = [f.channel(), f.channel(), f.channel()];
      const reader = f.user();
      const suspended: ServerSuspendedEvent = {
        eventId: randomUUID(),
        type: 'server.suspended',
        payload: { serverId, suspendedAt: at(1) },
      };

      await trackServers(suspended);
      await trackMessaging(messageCreated(c1, at(2), { serverId, authorId: reader }));
      await trackMessaging(messageCreated(c2, at(3), { serverId }));
      await trackMessaging(
        messageCreated(other, at(3), { serverId: otherServer, authorId: reader }),
      );
      assert.equal(await prisma.readState.count({ where: { channelId: { in: [c1, c2] } } }), 2);

      assert.equal(await trackServers(serverDeleted(serverId, at(10))), 'applied');

      // Del servidor borrado solo quedan las lápidas: sin señaladores ni puntero al
      // último mensaje (messaging ya los purgó) ni estado de suspensión.
      assert.equal(await prisma.readState.count({ where: { channelId: { in: [c1, c2] } } }), 0);
      for (const channelId of [c1, c2]) {
        const row = await channelRow(channelId);
        assert.equal(row?.deletedAt?.toISOString(), at(10).toISOString());
        assert.equal(row?.serverId, serverId);
        assert.equal(row?.lastMessageId, null);
        assert.equal(row?.lastMessageAt, null);
      }
      assert.equal(await prisma.serverSuspension.count({ where: { serverId } }), 0);
      // El otro servidor del mismo usuario queda igual.
      assert.equal(await prisma.readState.count({ where: { channelId: other } }), 1);
      assert.ok((await channelRow(other))?.lastMessageId);

      // Eventos tardíos (la outbox no garantiza orden) no reviven nada.
      await trackMessaging(messageCreated(c1, at(4), { serverId, authorId: reader }));
      assert.equal(await prisma.readState.count({ where: { channelId: c1 } }), 0);
      assert.equal((await channelRow(c1))?.lastMessageId, null);
      await trackServers({ ...suspended, eventId: randomUUID() });
      assert.equal(await prisma.serverSuspension.count({ where: { serverId } }), 0);
    },
  );

  await t.test('server.updated keeps only the newest updatedAt per server', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const otherServer = f.server();
    const updated = (target: string, updatedAt: Date): ServerUpdatedEvent => ({
      eventId: randomUUID(),
      type: 'server.updated',
      payload: { serverId: target, name: 'Name', iconUrl: null, bannerUrl: null, updatedAt },
    });
    const stored = async (target: string) =>
      (await prisma.serverUpdate.findUnique({ where: { serverId: target } }))?.updatedAt;

    assert.equal(await trackServers(updated(serverId, at(10))), 'applied');
    assert.deepEqual(await stored(serverId), at(10));
    // Más viejo o igual que el último aplicado: se registra como procesado y no pisa nada.
    assert.equal(await trackServers(updated(serverId, at(5))), 'ignored');
    assert.equal(await trackServers(updated(serverId, at(10))), 'ignored');
    assert.deepEqual(await stored(serverId), at(10));
    assert.equal(await trackServers(updated(serverId, at(11))), 'applied');
    assert.deepEqual(await stored(serverId), at(11));
    // Cada servidor lleva su propio orden.
    assert.equal(await trackServers(updated(otherServer, at(1))), 'applied');

    // server.deleted borra la fila y un server.updated tardío no la recrea.
    assert.equal(await trackServers(serverDeleted(serverId, at(20))), 'applied');
    assert.equal(await stored(serverId), undefined);
    assert.equal(await trackServers(updated(serverId, at(30))), 'ignored');
    assert.equal(await stored(serverId), undefined);
    assert.deepEqual(await stored(otherServer), at(1));
  });

  await t.test(
    'channel.deleted removes the read states and the pointer of that channel',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const serverId = f.server();
      const [gone, kept] = [f.channel(), f.channel()];
      const reader = f.user();
      await trackMessaging(messageCreated(gone, at(1), { serverId, authorId: reader }));
      await trackMessaging(messageCreated(kept, at(1), { serverId, authorId: reader }));

      assert.equal(await trackServers(channelDeleted(serverId, gone, at(5))), 'applied');

      assert.equal(await prisma.readState.count({ where: { channelId: gone } }), 0);
      assert.equal((await channelRow(gone))?.lastMessageId, null);
      assert.equal(await prisma.readState.count({ where: { channelId: kept } }), 1);
    },
  );

  await t.test(
    'a channel.deleted before a message.created keeps the channel deleted',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const serverId = f.server();
      const channelId = f.channel();

      assert.equal(await trackServers(channelDeleted(serverId, channelId, at(10))), 'applied');
      let row = await channelRow(channelId);
      assert.equal(row?.deletedAt?.toISOString(), at(10).toISOString());
      assert.equal(row?.lastMessageId, null);
      assert.equal(row?.lastMessageAt, null);

      await trackMessaging(messageCreated(channelId, at(5)));
      row = await channelRow(channelId);
      assert.equal(row?.deletedAt?.toISOString(), at(10).toISOString());
      assert.equal(row?.serverId, serverId);

      // Un segundo channel.deleted no mueve la fecha de borrado.
      assert.equal(await trackServers(channelDeleted(serverId, channelId, at(20))), 'ignored');
      assert.equal((await channelRow(channelId))?.deletedAt?.toISOString(), at(10).toISOString());
    },
  );

  await t.test('an older message.created does not overwrite a newer one', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const channelId = f.channel();
    const newer = messageCreated(channelId, at(10));
    const older = messageCreated(channelId, at(5));

    assert.equal(await trackMessaging(newer), 'applied');
    await trackMessaging(older);

    const row = await channelRow(channelId);
    assert.equal(row?.lastMessageId, newer.messageId);
    assert.equal(row?.lastMessageAt?.toISOString(), at(10).toISOString());

    const newest = messageCreated(channelId, at(20));
    await trackMessaging(newest);
    assert.equal((await channelRow(channelId))?.lastMessageId, newest.messageId);
  });

  await t.test("the author's read state only moves forward (GREATEST)", async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const channelId = f.channel();
    const authorId = f.user();
    const readState = () =>
      prisma.readState.findUnique({ where: { userId_channelId: { userId: authorId, channelId } } });

    await trackMessaging(messageCreated(channelId, at(10), { authorId }));
    assert.equal((await readState())?.lastReadAt.toISOString(), at(10).toISOString());

    // Otro mensaje del mismo autor, más viejo y en otro canal no lo pisa.
    const otherChannel = f.channel();
    await trackMessaging(messageCreated(otherChannel, at(1), { authorId }));
    const older = messageCreated(channelId, at(5), { authorId });
    assert.equal(await trackMessaging(older), 'ignored');
    assert.equal((await readState())?.lastReadAt.toISOString(), at(10).toISOString());

    await trackMessaging(messageCreated(channelId, at(15), { authorId }));
    assert.equal((await readState())?.lastReadAt.toISOString(), at(15).toISOString());

    // El mensaje de otro autor no toca el señalador de este.
    await trackMessaging(messageCreated(channelId, at(30)));
    assert.equal((await readState())?.lastReadAt.toISOString(), at(15).toISOString());
  });

  await t.test('mentions persist one row per mentioned user, excluding the author', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const channelId = f.channel();
    const authorId = f.user();
    const mentioned1 = f.user();
    const mentioned2 = f.user();
    const event = messageCreated(channelId, at(1), {
      authorId,
      serverId: f.server(),
      mentions: [mentioned1, mentioned2, mentioned1, authorId],
    });

    assert.equal(await trackMessaging(event), 'applied');

    const rows = await prisma.mention.findMany({ where: { messageId: event.messageId } });
    assert.deepEqual(rows.map((row) => row.userId).sort(), [mentioned1, mentioned2].sort());
    for (const row of rows) {
      assert.equal(row.channelId, channelId);
      assert.equal(row.authorId, authorId);
      assert.equal(row.createdAt.toISOString(), at(1).toISOString());
    }
  });

  await t.test('a re-delivered message.created does not duplicate mentions', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const channelId = f.channel();
    const mentioned = f.user();
    const event = messageCreated(channelId, at(1), {
      serverId: f.server(),
      mentions: [mentioned],
    });

    assert.equal(await trackMessaging(event), 'applied');
    assert.equal(await trackMessaging(event), 'duplicate');

    assert.equal(await prisma.mention.count({ where: { messageId: event.messageId } }), 1);
  });

  await t.test(
    'mentions persist even when the message does not advance the channel',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const channelId = f.channel();
      const mentioned = f.user();
      const serverId = f.server();

      await trackMessaging(messageCreated(channelId, at(10), { serverId }));
      const older = messageCreated(channelId, at(5), { serverId, mentions: [mentioned] });
      assert.equal(await trackMessaging(older), 'applied');

      assert.equal(await prisma.mention.count({ where: { messageId: older.messageId } }), 1);
      assert.equal(
        (await channelRow(channelId))?.lastMessageAt?.toISOString(),
        at(10).toISOString(),
      );
    },
  );

  await t.test('no mentions are stored for a deleted channel', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const channelId = f.channel();
    const mentioned = f.user();

    await trackServers(channelDeleted(serverId, channelId, at(1)));
    const event = messageCreated(channelId, at(5), { serverId, mentions: [mentioned] });
    await trackMessaging(event);

    assert.equal(await prisma.mention.count({ where: { messageId: event.messageId } }), 0);
  });

  await t.test('no mentions are stored for a channel of a deleted server', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const mentioned = f.user();

    await trackServers(serverDeleted(serverId, at(1)));
    // Canal nuevo de un servidor ya borrado: nace con deleted_at.
    const event = messageCreated(f.channel(), at(5), { serverId, mentions: [mentioned] });
    await trackMessaging(event);

    assert.equal(await prisma.mention.count({ where: { messageId: event.messageId } }), 0);
  });

  await t.test('no mentions are stored for a channel without a known server', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const event = messageCreated(f.channel(), at(5), { serverId: null, mentions: [f.user()] });

    await trackMessaging(event);

    assert.equal(await prisma.mention.count({ where: { messageId: event.messageId } }), 0);
  });

  await t.test('an older message of a live channel still stores its mentions', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const channelId = f.channel();
    await trackMessaging(messageCreated(channelId, at(10), { serverId }));

    // Sin serverId en el evento: se usa el del canal guardado.
    const older = messageCreated(channelId, at(5), { serverId: null, mentions: [f.user()] });
    assert.equal(await trackMessaging(older), 'applied');

    const [row] = await prisma.mention.findMany({ where: { messageId: older.messageId } });
    assert.equal(row?.serverId, serverId);
  });

  await t.test('serverId is filled in when it arrives and never overwritten', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const channelId = f.channel();
    const [first, second, third] = [f.server(), f.server(), f.server()];

    await trackMessaging(messageCreated(channelId, at(1)));
    assert.equal((await channelRow(channelId))?.serverId, null);

    // Aunque el mensaje sea más viejo, completa el serverId que faltaba.
    assert.equal(
      await trackMessaging(messageCreated(channelId, at(0), { serverId: first })),
      'applied',
    );
    let row = await channelRow(channelId);
    assert.equal(row?.serverId, first);
    assert.equal(row?.lastMessageAt?.toISOString(), at(1).toISOString());

    await trackMessaging(messageCreated(channelId, at(2), { serverId: second }));
    assert.equal((await channelRow(channelId))?.serverId, first);

    await trackServers(channelDeleted(third, channelId, at(3)));
    row = await channelRow(channelId);
    assert.equal(row?.serverId, first);
    assert.equal(row?.deletedAt?.toISOString(), at(3).toISOString());
  });

  await t.test('a channel first seen after its server was deleted is born deleted', async (st) => {
    const f = fixture();
    st.after(f.cleanup);
    const serverId = f.server();
    const late = f.channel();
    const unknownServer = f.channel();

    await trackServers(serverDeleted(serverId, at(10)));

    // server.deleted no podía marcarlo: el canal todavía no existía.
    await trackMessaging(messageCreated(late, at(5), { serverId }));
    assert.equal((await channelRow(late))?.deletedAt?.toISOString(), at(10).toISOString());

    // Canal conocido sin serverId: cuando el serverId llega, hereda el borrado.
    await trackMessaging(messageCreated(unknownServer, at(5)));
    assert.equal((await channelRow(unknownServer))?.deletedAt, null);
    await trackMessaging(messageCreated(unknownServer, at(6), { serverId }));
    assert.equal((await channelRow(unknownServer))?.deletedAt?.toISOString(), at(10).toISOString());
  });

  await t.test(
    'a membership.added racing an uncommitted server.deleted waits for it and is ignored',
    async (st) => {
      const f = fixture();
      st.after(f.cleanup);
      const serverId = f.server();
      const userId = f.user();

      // Transacción de server.deleted aplicada pero todavía sin commit.
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let markApplied!: () => void;
      const applied = new Promise<void>((resolve) => (markApplied = resolve));
      const deleting = prisma.$transaction(async (tx) => {
        await projectServersEvent(tx, serverDeleted(serverId, at(30)));
        markApplied();
        await hold;
      });
      await applied;

      // Sin el lock por servidor, este added no vería el borrado (sin commit) ni
      // el UPDATE de server.deleted vería la membresía nueva: quedaría abierta.
      const adding = trackServers(added(serverId, userId, at(40)));
      const race = await Promise.race([
        adding.then(() => 'finished' as const),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 300)),
      ]);
      release();
      await deleting;

      assert.equal(race, 'blocked', 'membership.added must wait for the server lock');
      assert.equal(await adding, 'ignored');
      assert.equal(await membership(serverId, userId), null);
    },
  );
});
