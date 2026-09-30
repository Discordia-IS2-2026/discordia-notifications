import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createEventProcessor,
  projectMessagingEvent,
  projectServersEvent,
} from '../../src/consumers/event-processor.js';
import type { TransactionalDb } from '../../src/consumers/event-processor.js';
import type { MessageCreatedEvent, ServersEvent } from '../../src/events/schemas.js';
import type { Tx } from '../../src/projections/projections.js';

// La semántica real de cada SQL se prueba contra PostgreSQL en
// test/integration/projections.test.ts; acá solo el flujo de la transacción.

interface FakeTx {
  tx: Tx;
  statements: string[];
}

/** Tx falso: cada $executeRaw devuelve el siguiente valor de `counts`. */
const fakeTx = (counts: number[]): FakeTx => {
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ').trim();
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => {
      statements.push(sql(strings));
      return counts.shift() ?? 0;
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      statements.push(sql(strings));
      return [{ locked: 1 }];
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
    return 2;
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
    return 1;
  });

  assert.equal(await process({ eventId: randomUUID() }), 'duplicate');
  assert.equal(applied, false);
});

test('an event that changes no rows is reported as ignored', async () => {
  const process = createEventProcessor(fakeDb(fakeTx([1])), async () => 0);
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
];

for (const [event, statement] of serversEvents) {
  test(`${event.type} takes the per-server lock and runs its projection`, async () => {
    const fake = fakeTx([1, 1, 1]);
    const changed = await projectServersEvent(fake.tx, event);

    assert.ok(changed > 0);
    assert.match(fake.statements[0] ?? '', /pg_advisory_xact_lock/);
    assert.match(fake.statements[1] ?? '', statement);
  });
}

test('server.deleted adds up every row it changed', async () => {
  const fake = fakeTx([0, 3, 2]);
  const changed = await projectServersEvent(fake.tx, {
    eventId: randomUUID(),
    type: 'server.deleted',
    payload: { serverId, deletedAt: new Date() },
  });
  assert.equal(changed, 5);
  assert.match(fake.statements[2] ?? '', /UPDATE server_memberships/);
  assert.match(fake.statements[3] ?? '', /UPDATE channels/);
});

const messageCreated = (serverIdValue?: string | null): MessageCreatedEvent => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId: randomUUID(),
  messageId: randomUUID(),
  authorId: randomUUID(),
  createdAt: new Date(),
  serverId: serverIdValue,
});

test('message.created updates the channel and the author read state', async () => {
  const fake = fakeTx([1, 0]);

  assert.equal(await projectMessagingEvent(fake.tx, messageCreated()), 1);
  // Sin serverId no hay servidor que bloquear.
  assert.equal(fake.statements.length, 2);
  assert.match(fake.statements[0] ?? '', /INSERT INTO channels AS c/);
  assert.match(fake.statements[1] ?? '', /INSERT INTO read_states AS r .* GREATEST/);
});

test('message.created with serverId takes the per-server lock first', async () => {
  const fake = fakeTx([0, 0]);

  assert.equal(await projectMessagingEvent(fake.tx, messageCreated(serverId)), 0);
  assert.match(fake.statements[0] ?? '', /pg_advisory_xact_lock/);
  assert.equal(fake.statements.length, 3);
});
