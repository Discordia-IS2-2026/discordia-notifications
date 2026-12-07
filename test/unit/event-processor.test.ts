import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createEventProcessor,
  projectMessagingEvent,
  projectServersEvent,
} from '../../src/consumers/event-processor.js';
import type { ProjectionResult, TransactionalDb } from '../../src/consumers/event-processor.js';
import { notificationEffects } from '../../src/notification-settings/notification-gate.js';
import type {
  DmCreatedEvent,
  MessageCreatedEvent,
  MessageDeletedEvent,
  ServersEvent,
} from '../../src/events/schemas.js';
import type { ChannelRow, Tx } from '../../src/projections/projections.js';
import { createPushNotifier } from '../../src/push/notifier.js';
import type { PushEffect, PushNotifier } from '../../src/push/notifier.js';
import { createRealtimeNotifier, noopNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';

// La semántica real de cada SQL se prueba contra PostgreSQL en
// test/integration/projections.test.ts; acá solo el flujo de la transacción.

interface FakeTx {
  tx: Tx;
  statements: string[];
}

/**
 * Tx falso: cada $executeRaw devuelve el siguiente valor de `counts`; cada
 * $queryRaw que no es el lock ni las preferencias devuelve el siguiente valor de
 * `rows`. Las preferencias de notificación (loadChannelSettings) devuelven
 * `settings` (por defecto, nadie configuró nada).
 */
const fakeTx = (counts: number[], rows: unknown[][] = [], settings: unknown[] = []): FakeTx => {
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ').trim();
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => {
      statements.push(sql(strings));
      return counts.shift() ?? 0;
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const statement = sql(strings);
      statements.push(statement);
      if (/pg_advisory_xact_lock/.test(statement)) return [{ locked: 1 }];
      // Chequeo de canal/servidor borrado de message.created: por defecto, no borrado.
      if (/AS gone/.test(statement)) return [{ gone: false }];
      if (/FROM notification_settings/.test(statement)) return settings;
      return rows.shift() ?? [];
    },
  } as unknown as Tx;
  return { tx, statements };
};

const fakeDb = (fake: FakeTx) =>
  ({
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => fn(fake.tx),
  }) as unknown as TransactionalDb;

test('a new event is claimed in processed_events and reported as applied', async () => {
  const fake = fakeTx([1, 2]);
  const seen: unknown[] = [];
  const process = createEventProcessor(fakeDb(fake), async (_tx, event: { eventId: string }) => {
    seen.push(event);
    return { changed: 2, effects: [] };
  });
  const event = { eventId: randomUUID() };

  assert.equal(await process(event), 'applied');
  assert.deepEqual(seen, [event]);
  assert.match(
    fake.statements[0] ?? '',
    /^INSERT INTO processed_events .* ON CONFLICT \(event_id\) DO NOTHING$/,
  );
});

test('an already processed eventId is a duplicate and is not applied again', async () => {
  const fake = fakeTx([0]);
  let applied = false;
  const process = createEventProcessor(fakeDb(fake), async () => {
    applied = true;
    return { changed: 1, effects: [] };
  });

  assert.equal(await process({ eventId: randomUUID() }), 'duplicate');
  assert.equal(applied, false);
});

test('an event that changes no rows is reported as ignored', async () => {
  const process = createEventProcessor(fakeDb(fakeTx([1])), async () => ({
    changed: 0,
    effects: [],
  }));
  assert.equal(await process({ eventId: randomUUID() }), 'ignored');
});

test('errors inside the transaction propagate so the consumer can retry', async () => {
  const process = createEventProcessor(fakeDb(fakeTx([1])), async () => {
    throw new Error('connection terminated');
  });
  await assert.rejects(process({ eventId: randomUUID() }), { message: 'connection terminated' });
});

const serverId = randomUUID();
const envelope = { eventId: randomUUID(), serverId };

const serversEvents: Array<[ServersEvent, RegExp]> = [
  [
    {
      eventId: envelope.eventId,
      type: 'membership.added',
      payload: { serverId, userId: randomUUID(), joinedAt: new Date() },
    },
    /INSERT INTO server_memberships .* WHERE NOT EXISTS \(SELECT 1 FROM deleted_servers/,
  ],
  [
    {
      eventId: envelope.eventId,
      type: 'membership.revoked',
      payload: { serverId, userId: randomUUID(), revokedAt: new Date() },
    },
    /INSERT INTO server_memberships .* VALUES .* NULL/,
  ],
  [
    {
      eventId: envelope.eventId,
      type: 'server.deleted',
      payload: { serverId, deletedAt: new Date() },
    },
    /INSERT INTO deleted_servers/,
  ],
  [
    {
      eventId: envelope.eventId,
      type: 'channel.deleted',
      payload: { serverId, channelId: randomUUID(), deletedAt: new Date() },
    },
    /INSERT INTO channels .* COALESCE\(channels\.deleted_at/,
  ],
  [
    {
      eventId: envelope.eventId,
      type: 'server.suspended',
      payload: { serverId, suspendedAt: new Date() },
    },
    /INSERT INTO server_suspensions .* WHERE server_suspensions\.occurred_at < EXCLUDED\.occurred_at/,
  ],
  [
    {
      eventId: envelope.eventId,
      type: 'server.reactivated',
      payload: { serverId, reactivatedAt: new Date() },
    },
    /INSERT INTO server_suspensions .* WHERE server_suspensions\.occurred_at < EXCLUDED\.occurred_at/,
  ],
];

for (const [event, statement] of serversEvents) {
  test(`${event.type} takes the per-server lock and runs its projection`, async () => {
    const fake = fakeTx([1, 1, 1]);
    const { changed } = await projectServersEvent(fake.tx, event);

    assert.ok(changed > 0);
    assert.match(fake.statements[0] ?? '', /pg_advisory_xact_lock/);
    assert.match(fake.statements[1] ?? '', statement);
  });
}

test('server.deleted adds up every row it changed', async () => {
  const fake = fakeTx([0, 3, 2]);
  const { changed } = await projectServersEvent(fake.tx, {
    eventId: randomUUID(),
    type: 'server.deleted',
    payload: { serverId, deletedAt: new Date() },
  });
  assert.equal(changed, 5);
  assert.match(fake.statements[2] ?? '', /UPDATE server_memberships/);
  assert.match(fake.statements[3] ?? '', /UPDATE channels/);
});

const messageCreated = (
  serverIdValue?: string | null,
  mentions: string[] = [],
): MessageCreatedEvent => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId: randomUUID(),
  messageId: randomUUID(),
  authorId: randomUUID(),
  createdAt: new Date('2026-09-30T12:00:00.000Z'),
  mentions,
  serverId: serverIdValue,
});

/**
 * Lo que terminaría en los sockets: los efectos de la proyección más los que arma el
 * gate con sus notificaciones pendientes, como si todos vieran el canal.
 */
const published = (result: ProjectionResult): RealtimeEffect[] => [
  ...result.effects,
  ...(result.notifications
    ? notificationEffects(result.notifications, everyone(result)).effects
    : []),
];
const everyone = (result: ProjectionResult) =>
  new Set(result.notifications?.candidates.map((c) => c.userId.toLowerCase()) ?? []);

/** La fila de channels que devolvería el RETURNING del upsert. */
const channelRow = (
  event: MessageCreatedEvent,
  overrides: Partial<ChannelRow> = {},
): ChannelRow => ({
  serverId: serverId,
  lastMessageId: event.messageId,
  lastMessageAt: event.createdAt,
  deletedAt: null,
  ...overrides,
});

test('message.created updates the channel and the author read state', async () => {
  const event = messageCreated();
  const fake = fakeTx([0], [[channelRow(event, { serverId: null })]]);

  assert.deepEqual(await projectMessagingEvent(fake.tx, event), { changed: 1, effects: [] });
  // Sin serverId no hay servidor que bloquear: chequeo de borrado, canal y señalador.
  assert.equal(fake.statements.length, 3);
  assert.match(fake.statements[0] ?? '', /AS gone/);
  assert.match(fake.statements[1] ?? '', /INSERT INTO channels AS c .* RETURNING/);
  assert.match(fake.statements[2] ?? '', /INSERT INTO read_states AS r .* GREATEST/);
});

test('a late message.created for a deleted channel changes nothing', async () => {
  const fake = fakeTx([1]);
  const tx = {
    ...fake.tx,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS gone/.test(strings.join('?'))
        ? [{ gone: true }]
        : (fake.tx.$queryRaw as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(
            strings,
            ...values,
          ),
  } as unknown as Tx;

  assert.deepEqual(await projectMessagingEvent(tx, messageCreated(serverId)), {
    changed: 0,
    effects: [],
  });
  // Ni el puntero al último mensaje ni el señalador del autor: ya se borraron.
  assert.ok(
    !fake.statements.some((statement) => /INSERT INTO (channels|read_states)/.test(statement)),
  );
});

test('message.created with serverId takes the per-server lock first', async () => {
  const fake = fakeTx([0]);

  assert.deepEqual(await projectMessagingEvent(fake.tx, messageCreated(serverId)), {
    changed: 0,
    effects: [],
  });
  assert.match(fake.statements[0] ?? '', /pg_advisory_xact_lock/);
  assert.equal(fake.statements.length, 4);
});

test('message.created that advances the channel yields channel.activity with the row serverId', async () => {
  // El evento no trae serverId: se usa el que ya estaba guardado en la fila.
  const event = messageCreated();
  const fake = fakeTx([1], [[channelRow(event)]]);

  assert.deepEqual(await projectMessagingEvent(fake.tx, event), {
    changed: 2,
    effects: [
      {
        type: 'channel.activity',
        serverId,
        channelId: event.channelId,
        lastMessageId: event.messageId,
        lastMessageAt: event.createdAt,
        authorId: event.authorId,
      },
    ],
  });
});

test('message.created yields no channel.activity when it does not advance the channel', async () => {
  const event = messageCreated(serverId);
  const cases: Array<[string, unknown[][]]> = [
    ['older message (no row returned)', [[]]],
    ['only server_id filled in', [[channelRow(event, { lastMessageId: randomUUID() })]]],
    ['channel without server_id', [[channelRow(event, { serverId: null })]]],
    ['deleted channel', [[channelRow(event, { deletedAt: new Date() })]]],
  ];

  for (const [name, rows] of cases) {
    const { effects } = await projectMessagingEvent(fakeTx([1], rows).tx, event);
    assert.deepEqual(effects, [], name);
  }
});

test('message.created without mentions does not insert rows nor emit mention.received', async () => {
  const event = messageCreated(serverId);
  const fake = fakeTx([1], [[channelRow(event)]]);

  const { effects } = await projectMessagingEvent(fake.tx, event);

  assert.equal(
    fake.statements.some((statement) => statement.includes('INSERT INTO mentions')),
    false,
  );
  assert.deepEqual(
    effects.map((effect) => effect.type),
    ['channel.activity'],
  );
});

test('message.created with mentions inserts a row per recipient and emits mention.received', async () => {
  const mentionedId = randomUUID();
  const event = messageCreated(serverId, [mentionedId]);
  const fake = fakeTx([1], [[channelRow(event)], [{ userId: mentionedId }]]);

  const result = await projectMessagingEvent(fake.tx, event);
  const { changed } = result;

  assert.equal(changed, 3);
  // Lock del servidor, chequeo de borrado, canal, señalador y menciones.
  assert.match(
    fake.statements[4] ?? '',
    /INSERT INTO mentions .* ON CONFLICT \(user_id, message_id\) DO NOTHING RETURNING/,
  );
  assert.deepEqual(published(result), [
    {
      type: 'channel.activity',
      serverId,
      channelId: event.channelId,
      lastMessageId: event.messageId,
      lastMessageAt: event.createdAt,
      authorId: event.authorId,
    },
    {
      type: 'mention.received',
      userId: mentionedId,
      serverId,
      channelId: event.channelId,
      messageId: event.messageId,
      authorId: event.authorId,
      createdAt: event.createdAt,
      notify: true,
    },
  ]);
});

test('mention.received is emitted even when the message does not advance the channel', async () => {
  const mentionedId = randomUUID();
  const event = messageCreated(serverId, [mentionedId]);
  // El canal ya tenía un mensaje más nuevo: el upsert no avanza (aunque devuelve la fila).
  const fake = fakeTx(
    [0],
    [[channelRow(event, { lastMessageId: randomUUID() })], [{ userId: mentionedId }]],
  );

  const result = await projectMessagingEvent(fake.tx, event);

  assert.deepEqual(published(result), [
    {
      type: 'mention.received',
      userId: mentionedId,
      serverId,
      channelId: event.channelId,
      messageId: event.messageId,
      authorId: event.authorId,
      createdAt: event.createdAt,
      notify: true,
    },
  ]);
});

test('mentions of an older message use the stored channel state to decide', async () => {
  const mentionedId = randomUUID();
  const event = messageCreated(serverId, [mentionedId]);
  // El upsert no tocó la fila (había un mensaje más nuevo): se lee el estado guardado.
  const fake = fakeTx([0], [[], [{ serverId, deletedAt: null }], [{ userId: mentionedId }]]);

  const result = await projectMessagingEvent(fake.tx, event);

  assert.equal(result.changed, 1);
  assert.match(fake.statements[4] ?? '', /SELECT server_id::text AS "serverId", deleted_at/);
  assert.match(fake.statements[5] ?? '', /INSERT INTO mentions/);
  assert.deepEqual(
    published(result).map((effect) => effect.type),
    ['mention.received'],
  );
});

test('no mentions are inserted nor emitted for a deleted channel or server, or without server_id', async () => {
  const mentionedId = randomUUID();
  const event = messageCreated(serverId, [mentionedId]);
  // Un server.deleted también marca deleted_at en sus canales: el mismo caso.
  const cases: Array<[string, unknown[][]]> = [
    ['deleted channel (upserted row)', [[channelRow(event, { deletedAt: new Date() })]]],
    ['deleted channel (stored row)', [[], [{ serverId, deletedAt: new Date() }]]],
    ['channel without server_id', [[], [{ serverId: null, deletedAt: null }]]],
  ];

  for (const [name, rows] of cases) {
    const fake = fakeTx([0], rows);
    const { changed, effects } = await projectMessagingEvent(fake.tx, event);

    assert.equal(
      fake.statements.some((statement) => statement.includes('INSERT INTO mentions')),
      false,
      name,
    );
    assert.equal(
      effects.some((effect) => effect.type === 'mention.received'),
      false,
      name,
    );
    assert.equal(changed, name.startsWith('deleted channel (upserted') ? 1 : 0, name);
  }
});

test('only the author mentioned does not touch mentions at all', async () => {
  const event = messageCreated(serverId);
  event.mentions = [event.authorId];
  const fake = fakeTx([0], [[]]);

  await projectMessagingEvent(fake.tx, event);

  assert.equal(
    fake.statements.some((statement) => /mentions|SELECT server_id/.test(statement)),
    false,
  );
});

const memberId = randomUUID();
const revokedAt = new Date('2026-09-30T11:00:00.000Z');
const membershipCases: Array<[ServersEvent, RealtimeEffect]> = [
  [
    {
      eventId: randomUUID(),
      type: 'membership.added',
      payload: { serverId, userId: memberId, joinedAt: new Date() },
    },
    { type: 'membership.joined', userId: memberId, serverId },
  ],
  [
    {
      eventId: randomUUID(),
      type: 'membership.revoked',
      payload: { serverId, userId: memberId, revokedAt, reason: 'BANNED' },
    },
    { type: 'membership.left', userId: memberId, serverId, reason: 'BANNED', revokedAt },
  ],
  [
    {
      eventId: randomUUID(),
      type: 'membership.revoked',
      payload: { serverId, userId: memberId, revokedAt },
    },
    // Eventos sin reason: se tratan como abandono.
    { type: 'membership.left', userId: memberId, serverId, reason: 'LEFT', revokedAt },
  ],
  [
    {
      eventId: randomUUID(),
      type: 'server.deleted',
      payload: { serverId, deletedAt: new Date() },
    },
    { type: 'server.closed', serverId },
  ],
];

for (const [event, effect] of membershipCases) {
  test(`${event.type} yields ${effect.type} only when applied`, async () => {
    assert.deepEqual((await projectServersEvent(fakeTx([1, 0, 0]).tx, event)).effects, [effect]);
    assert.deepEqual((await projectServersEvent(fakeTx([0, 0, 0]).tx, event)).effects, []);
  });
}

test('channel.deleted yields no realtime effect', async () => {
  const { effects } = await projectServersEvent(fakeTx([1]).tx, {
    eventId: randomUUID(),
    type: 'channel.deleted',
    payload: { serverId, channelId: randomUUID(), deletedAt: new Date() },
  });
  assert.deepEqual(effects, []);
});

const recordingNotifier = () => {
  const published: RealtimeEffect[][] = [];
  const notifier: RealtimeNotifier = {
    publish: (effects) => published.push([...effects]),
    channelRead: () => undefined,
    allRead: () => undefined,
  };
  return { notifier, published };
};

const effect: RealtimeEffect = { type: 'server.closed', serverId };

test('effects are published after the transaction resolves, only when applied', async () => {
  const { notifier, published } = recordingNotifier();
  let committed = false;
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const result = await fn(fakeTx([1]).tx);
      assert.deepEqual(published, [], 'nothing is published inside the transaction');
      committed = true;
      return result;
    },
  } as unknown as TransactionalDb;
  const process = createEventProcessor(
    db,
    async () => ({ changed: 1, effects: [effect] }),
    notifier,
  );

  assert.equal(await process({ eventId: randomUUID() }), 'applied');
  assert.ok(committed);
  assert.deepEqual(published, [[effect]]);
});

test('duplicate and ignored events publish nothing', async () => {
  const { notifier, published } = recordingNotifier();
  const project = async () => ({ changed: 0, effects: [effect] });

  assert.equal(
    await createEventProcessor(fakeDb(fakeTx([0])), project, notifier)({ eventId: randomUUID() }),
    'duplicate',
  );
  assert.equal(
    await createEventProcessor(fakeDb(fakeTx([1])), project, notifier)({ eventId: randomUUID() }),
    'ignored',
  );
  assert.deepEqual(published, []);
});

test('a failed transaction publishes nothing', async () => {
  const { notifier, published } = recordingNotifier();
  const db = {
    $transaction: async () => {
      throw new Error('could not serialize access');
    },
  } as unknown as TransactionalDb;
  const process = createEventProcessor(
    db,
    async () => ({ changed: 1, effects: [effect] }),
    notifier,
  );

  await assert.rejects(process({ eventId: randomUUID() }));
  assert.deepEqual(published, []);
});

test('a failing emit does not change the outcome', async () => {
  const { io } = fakeIo({ fail: true });
  const { entries, logger } = spyLogger();
  const process = createEventProcessor(
    fakeDb(fakeTx([1])),
    async () => ({ changed: 1, effects: [effect] }),
    createRealtimeNotifier(io, logger),
  );

  assert.equal(await process({ eventId: randomUUID() }), 'applied');
  assert.deepEqual(
    entries.map(([level, context]) => [level, context.event]),
    [
      ['warn', 'server.deleted'],
      ['warn', 'server.closed'],
    ],
  );
});

for (const [type, suspended] of [
  ['server.suspended', true],
  ['server.reactivated', false],
] as const) {
  test(`${type} announces the new state only when it was applied`, async () => {
    const event = (
      type === 'server.suspended'
        ? { eventId: randomUUID(), type, payload: { serverId, suspendedAt: new Date() } }
        : { eventId: randomUUID(), type, payload: { serverId, reactivatedAt: new Date() } }
    ) as ServersEvent;

    assert.deepEqual(await projectServersEvent(fakeTx([1]).tx, event), {
      changed: 1,
      effects: [{ type: 'server.suspension', serverId, suspended }],
    });
    // Un evento más viejo que el estado guardado (0 filas) no emite nada.
    assert.deepEqual(await projectServersEvent(fakeTx([0]).tx, event), {
      changed: 0,
      effects: [],
    });
  });
}

const serverUpdated = (updatedAt = new Date('2026-10-29T15:00:00.000Z')): ServersEvent => ({
  eventId: randomUUID(),
  type: 'server.updated',
  payload: {
    serverId,
    name: 'Renamed',
    iconUrl: 'https://media.test/discordia-media/server_icon/a.png',
    bannerUrl: null,
    updatedAt,
  },
});

test('server.updated re-emits the snapshot only when it is newer than the last one', async () => {
  const event = serverUpdated();
  const fake = fakeTx([1]);
  assert.deepEqual(await projectServersEvent(fake.tx, event), {
    changed: 1,
    effects: [
      {
        type: 'server.updated',
        serverId,
        name: 'Renamed',
        iconUrl: 'https://media.test/discordia-media/server_icon/a.png',
        bannerUrl: null,
        updatedAt: new Date('2026-10-29T15:00:00.000Z'),
      },
    ],
  });
  assert.match(fake.statements[0] ?? '', /pg_advisory_xact_lock/);
  assert.match(
    fake.statements[1] ?? '',
    /INSERT INTO server_updates .* WHERE server_updates\.updated_at < EXCLUDED\.updated_at$/,
  );
  // Más viejo que el guardado, o servidor borrado (0 filas): no se reemite.
  assert.deepEqual(await projectServersEvent(fakeTx([0]).tx, event), { changed: 0, effects: [] });
});

test('server.updated is emitted after the commit, once per eventId', async () => {
  const event = serverUpdated();
  const order: string[] = [];
  const published: RealtimeEffect[][] = [];
  const claims = new Set<string>();
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      // processed_events: la primera vez se inserta (1), la reentrega choca (0).
      const claimed = claims.has(event.eventId) ? 0 : 1;
      claims.add(event.eventId);
      const result = await fn(fakeTx([claimed, 1]).tx);
      order.push('commit');
      return result;
    },
  } as unknown as TransactionalDb;
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    publish: (effects) => {
      order.push('emit');
      published.push([...effects]);
    },
  };
  const process = createEventProcessor(db, projectServersEvent, realtime);

  assert.equal(await process(event), 'applied');
  assert.equal(await process(event), 'duplicate');
  assert.deepEqual(order, ['commit', 'emit', 'commit']);
  assert.equal(published.length, 1);
  assert.equal(published[0]?.[0]?.type, 'server.updated');
});

test('report.created forwards the notice to every reviewer, once per eventId', async () => {
  const reviewerIds = [randomUUID(), randomUUID()];
  const reportId = randomUUID();
  const createdAt = new Date('2026-10-31T12:00:00.000Z');
  const event: ServersEvent = {
    eventId: randomUUID(),
    type: 'report.created',
    payload: { reportId, serverId, targetType: 'USER', reviewerIds, createdAt },
  };
  const fake = fakeTx([]);
  assert.deepEqual(await projectServersEvent(fake.tx, event), {
    changed: 1,
    effects: [
      { type: 'report.created', reviewerIds, serverId, reportId, targetType: 'USER', createdAt },
    ],
  });
  // Nada que proyectar: no toca ninguna tabla.
  assert.deepEqual(fake.statements, []);

  const published: RealtimeEffect[][] = [];
  const claims = new Set<string>();
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const claimed = claims.has(event.eventId) ? 0 : 1;
      claims.add(event.eventId);
      return fn(fakeTx([claimed]).tx);
    },
  } as unknown as TransactionalDb;
  const process = createEventProcessor(db, projectServersEvent, {
    ...noopNotifier,
    publish: (effects) => published.push([...effects]),
  });
  assert.equal(await process(event), 'applied');
  assert.equal(await process(event), 'duplicate');
  assert.equal(published.length, 1);
});

test('report.resolved forwards the closing status to every reviewer', async () => {
  const reviewerIds = [randomUUID()];
  const reportId = randomUUID();
  const resolvedBy = randomUUID();
  const resolvedAt = new Date('2026-10-31T13:00:00.000Z');
  const event: ServersEvent = {
    eventId: randomUUID(),
    type: 'report.resolved',
    payload: { reportId, serverId, status: 'RESOLVED', resolvedBy, reviewerIds, resolvedAt },
  };
  assert.deepEqual(await projectServersEvent(fakeTx([]).tx, event), {
    changed: 1,
    effects: [
      {
        type: 'report.resolved',
        reviewerIds,
        serverId,
        reportId,
        status: 'RESOLVED',
        resolvedBy,
        resolvedAt,
      },
    ],
  });
});

const dm = (overrides: Partial<DmCreatedEvent> = {}): DmCreatedEvent => ({
  eventId: randomUUID(),
  type: 'dm.created',
  conversationId: randomUUID(),
  messageId: randomUUID(),
  senderId: randomUUID(),
  recipientId: randomUUID(),
  createdAt: new Date('2026-10-20T12:00:00.000Z'),
  ...overrides,
});

test('dm.created upserts the conversation, advances the sender and stores the recipient row', async () => {
  const event = dm();
  const senderReadAt = event.createdAt;
  // conversación (1), señalador del remitente (fila devuelta), DM recibido (1),
  // y lo que le queda sin leer al remitente.
  const fake = fakeTx([1, 1], [[{ lastReadAt: senderReadAt }], [{ unreadCount: 2 }]]);

  const { changed, effects } = await projectMessagingEvent(fake.tx, event);

  assert.equal(changed, 3);
  assert.match(
    fake.statements[0] ?? '',
    /INSERT INTO direct_conversations AS dc .* LEAST\(.* GREATEST\(.* last_message_at = EXCLUDED.last_message_at WHERE dc.last_message_at < EXCLUDED.last_message_at/,
  );
  assert.match(
    fake.statements[1] ?? '',
    /INSERT INTO direct_read_states AS r .* GREATEST\(r.last_read_at/,
  );
  assert.match(
    fake.statements[2] ?? '',
    /INSERT INTO direct_inbox .* ON CONFLICT \(recipient_id, message_id\) DO NOTHING/,
  );
  // La cuenta del remitente es el fragmento unreadDirects (el fake solo ve el "?").
  assert.equal(fake.statements.length, 4);
  // Sin lock: ningún pg_advisory_xact_lock.
  assert.equal(
    fake.statements.some((statement) => /pg_advisory/.test(statement)),
    false,
  );
  assert.deepEqual(effects, [
    {
      type: 'dm.activity',
      userId: event.recipientId,
      conversationId: event.conversationId,
      senderId: event.senderId,
      messageId: event.messageId,
      createdAt: event.createdAt,
    },
    {
      type: 'dm.read',
      userId: event.senderId,
      conversationId: event.conversationId,
      lastReadAt: senderReadAt,
      unreadCount: 2,
    },
  ]);
});

test('dm.created without a new recipient row does not announce dm.activity', async () => {
  // Mismo messageId con otro eventId: la fila ya estaba y nada avanzó.
  const fake = fakeTx([0, 0], [[]]);

  const { changed, effects } = await projectMessagingEvent(fake.tx, dm());

  assert.equal(changed, 0);
  assert.deepEqual(effects, []);
  // Sin avance del remitente, no se recalcula su cuenta.
  assert.equal(fake.statements.length, 3);
});

test('an older dm.created still delivers the DM, without moving the conversation', async () => {
  const fake = fakeTx([0, 1], [[]]);

  const { changed, effects } = await projectMessagingEvent(fake.tx, dm());

  assert.equal(changed, 1);
  assert.deepEqual(
    effects.map((effect) => effect.type),
    ['dm.activity'],
  );
});

test('a duplicated dm.created eventId is not projected again', async () => {
  const { notifier, published } = recordingNotifier();
  const process = createEventProcessor(fakeDb(fakeTx([0])), projectMessagingEvent, notifier);

  assert.equal(await process(dm()), 'duplicate');
  assert.deepEqual(published, []);
});

test('message.created still goes through the channel projection', async () => {
  const event = messageCreated();
  const fake = fakeTx([0], [[channelRow(event, { serverId: null })]]);

  await projectMessagingEvent(fake.tx, event);

  // Después del chequeo de canal borrado.
  assert.match(fake.statements[1] ?? '', /INSERT INTO channels AS c/);
  assert.equal(
    fake.statements.some((statement) => /direct_/.test(statement)),
    false,
  );
});

// --- Push: mismos efectos que mention.received y dm.activity, otro notifier. ---

/** Los push que armaría el gate (todos ven el canal) para un message.created. */
const mentionPushes = (result: ProjectionResult): PushEffect[] =>
  result.notifications ? notificationEffects(result.notifications, everyone(result)).push : [];

const recordingPush = () => {
  const published: PushEffect[][] = [];
  const notifier: PushNotifier = {
    publish: (effects) => {
      published.push([...effects]);
    },
    drain: async () => undefined,
  };
  return { notifier, published };
};

test('message.created yields one mention push per inserted mention row', async () => {
  const [first, second] = [randomUUID(), randomUUID()];
  const event = messageCreated(serverId, [first, second, randomUUID()]);
  // La tercera ya estaba (ON CONFLICT DO NOTHING): solo dos filas nuevas.
  const fake = fakeTx([1], [[channelRow(event)], [{ userId: first }, { userId: second }]]);

  const result = await projectMessagingEvent(fake.tx, event);

  assert.deepEqual(
    mentionPushes(result),
    [first, second].map((userId) => ({
      type: 'mention',
      userId,
      serverId,
      channelId: event.channelId,
      messageId: event.messageId,
    })),
  );
});

test('no mention push for the author alone, a deleted channel or a channel without server', async () => {
  const onlyAuthor = messageCreated(serverId);
  onlyAuthor.mentions = [onlyAuthor.authorId];
  assert.deepEqual(
    mentionPushes(await projectMessagingEvent(fakeTx([0], [[]]).tx, onlyAuthor)),
    [],
    'only the author mentioned',
  );

  const event = messageCreated(serverId, [randomUUID()]);
  const cases: Array<[string, unknown[][]]> = [
    ['deleted channel', [[channelRow(event, { deletedAt: new Date() })]]],
    ['deleted server (stored row)', [[], [{ serverId, deletedAt: new Date() }]]],
    ['channel without server_id', [[], [{ serverId: null, deletedAt: null }]]],
  ];
  for (const [name, rows] of cases) {
    assert.deepEqual(
      mentionPushes(await projectMessagingEvent(fakeTx([0], rows).tx, event)),
      [],
      name,
    );
  }
});

test('dm.created yields a dm push to the recipient only when its row is new', async () => {
  const event = dm();
  const delivered = await projectMessagingEvent(fakeTx([1, 1], [[]]).tx, event);
  assert.deepEqual(delivered.push, [
    {
      type: 'dm',
      userId: event.recipientId,
      conversationId: event.conversationId,
      messageId: event.messageId,
    },
  ]);

  // La fila del destinatario ya estaba (mismo messageId): ni dm.activity ni push.
  assert.deepEqual((await projectMessagingEvent(fakeTx([0, 0], [[]]).tx, dm())).push, []);
});

test('push effects are published after the commit, only for applied events', async () => {
  const pushEffect: PushEffect = {
    type: 'dm',
    userId: randomUUID(),
    conversationId: randomUUID(),
    messageId: randomUUID(),
  };
  const project = (changed: number) => async () => ({ changed, effects: [], push: [pushEffect] });

  const applied = recordingPush();
  let committed = false;
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const result = await fn(fakeTx([1]).tx);
      assert.deepEqual(applied.published, [], 'nothing is sent inside the transaction');
      committed = true;
      return result;
    },
  } as unknown as TransactionalDb;
  const process = createEventProcessor(db, project(1), undefined, applied.notifier);
  assert.equal(await process({ eventId: randomUUID() }), 'applied');
  assert.ok(committed);
  assert.deepEqual(applied.published, [[pushEffect]]);

  const skipped = recordingPush();
  for (const [claimed, expected] of [
    [0, 'duplicate'],
    [1, 'ignored'],
  ] as const) {
    const outcome = await createEventProcessor(
      fakeDb(fakeTx([claimed])),
      project(0),
      undefined,
      skipped.notifier,
    )({ eventId: randomUUID() });
    assert.equal(outcome, expected);
  }
  assert.deepEqual(skipped.published, []);
});

test('a failing push never changes the outcome nor delays it', async () => {
  const { entries, logger } = spyLogger();
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const push = createPushNotifier({
    repository: {
      listTargets: async () => {
        await blocked;
        throw new Error('database unavailable');
      },
      deleteTarget: async () => undefined,
      unreadMentions: async () => 1,
      unreadDirectMessages: async () => 1,
    },
    sender: { send: async () => undefined },
    logger,
  });
  const process = createEventProcessor(
    fakeDb(fakeTx([1])),
    async () => ({
      changed: 1,
      effects: [],
      push: [
        { type: 'dm', userId: randomUUID(), conversationId: randomUUID(), messageId: randomUUID() },
      ] satisfies PushEffect[],
    }),
    undefined,
    push,
  );

  // Resuelve aunque el push sigue esperando a la base.
  assert.equal(await process({ eventId: randomUUID() }), 'applied');
  release();
  await push.drain();
  assert.deepEqual(
    entries.map(([level, , message]) => [level, message]),
    [['warn', 'push delivery failed']],
  );
});

test('message.deleted removes the mentions and tells each user with it unread its new count', async () => {
  const [channelId, serverId, ana, bruno] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const createdAt = new Date('2026-12-01T10:00:00.000Z');
  const readPoint = new Date('2026-12-01T09:00:00.000Z');
  const event: MessageDeletedEvent = {
    eventId: randomUUID(),
    type: 'message.deleted',
    channelId,
    messageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
    serverId,
  };
  // Lápida, después: menciones borradas (ana y bruno) y, de ellas, las que estaban sin leer.
  const fake = fakeTx(
    [1],
    [
      [
        { userId: ana, createdAt },
        { userId: bruno, createdAt },
      ],
      [{ userId: ana, readPoint, mentionCount: 2 }],
    ],
  );

  const result = await projectMessagingEvent(fake.tx, event);

  assert.equal(result.changed, 3);
  assert.deepEqual(result.effects, [
    { type: 'channel.read_state', userId: ana, channelId, lastReadAt: readPoint, mentionCount: 2 },
  ]);
  assert.ok(fake.statements.some((sql) => /^INSERT INTO deleted_messages/.test(sql)));
  assert.ok(fake.statements.some((sql) => /^DELETE FROM mentions WHERE message_id/.test(sql)));
});

test('message.deleted of a message without mentions only leaves the tombstone', async () => {
  const fake = fakeTx([1], [[]]);
  const result = await projectMessagingEvent(fake.tx, {
    eventId: randomUUID(),
    type: 'message.deleted',
    channelId: randomUUID(),
    messageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
    serverId: randomUUID(),
  });
  assert.deepEqual(result, { changed: 1, effects: [] });
});

test('channel.activity goes through the gate (only to who can see the channel), the rest straight', async () => {
  const fake = fakeTx([1, 1]);
  const published: RealtimeEffect[] = [];
  const activities: unknown[] = [];
  const realtime = {
    ...noopNotifier,
    publish: (e: readonly RealtimeEffect[]) => published.push(...e),
  };
  const serverId = randomUUID();
  const channelId = randomUUID();
  const lastMessageAt = new Date('2026-12-01T10:00:00.000Z');
  const process = createEventProcessor(
    fakeDb(fake),
    async () => ({
      changed: 1,
      effects: [
        {
          type: 'channel.activity',
          serverId,
          channelId,
          lastMessageId: 'm',
          lastMessageAt,
          authorId: 'a',
        },
        { type: 'membership.joined', userId: 'u', serverId },
      ],
    }),
    realtime,
    undefined,
    {
      publish: () => undefined,
      publishActivity: (activity) => activities.push(activity),
      drain: async () => undefined,
    },
  );

  assert.equal(await process({ eventId: randomUUID() }), 'applied');
  assert.deepEqual(activities, [
    { serverId, channelId, lastMessageId: 'm', lastMessageAt, authorId: 'a' },
  ]);
  assert.deepEqual(published, [{ type: 'membership.joined', userId: 'u', serverId }]);
});

test('prepare runs before the transaction and the projection gets its result', async () => {
  const fake = fakeTx([1]);
  const seen: unknown[] = [];
  const process = createEventProcessor(
    fakeDb(fake),
    async (_tx, event: { eventId: string; mentions: string[] }) => {
      seen.push(event.mentions);
      return { changed: 1, effects: [] };
    },
    undefined,
    undefined,
    undefined,
    async (event) => ({ ...event, mentions: ['visible'] }),
  );
  await process({ eventId: randomUUID(), mentions: ['visible', 'hidden'] });
  assert.deepEqual(seen, [['visible']]);
});
