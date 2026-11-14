import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Channel, ConsumeMessage } from 'amqplib';
import { Server } from 'socket.io';
import { io as connectClient } from 'socket.io-client';
import { handleDelivery } from '../../src/consumers/event-consumer.js';
import { createEventProcessor, projectServersEvent } from '../../src/consumers/event-processor.js';
import type { TransactionalDb } from '../../src/consumers/event-processor.js';
import { SERVERS_ROUTING_KEYS } from '../../src/consumers/servers.consumer.js';
import { parseServersEvent } from '../../src/events/parse.js';
import type { ServersEvent } from '../../src/events/schemas.js';
import type { Tx } from '../../src/projections/projections.js';
import { MEMBER_TIMEOUT_CHANGED, createRealtimeNotifier } from '../../src/realtime/notifier.js';
import { serverRoom, userRoom } from '../../src/realtime/rooms.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';

const serverId = randomUUID();
const userId = randomUUID();

// Misma forma que serializeEvent de discordia-servers: payload en la raíz y en `payload`.
const serversMessage = (
  type: string,
  payload: Record<string, unknown>,
  eventId = randomUUID(),
) => ({
  ...payload,
  eventId,
  type,
  occurredAt: '2026-11-14T12:00:00.000Z',
  payload,
});

const delivery = (body: unknown, routingKey: string) =>
  ({
    content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    fields: { routingKey },
  }) as unknown as ConsumeMessage;

/** processed_events en memoria: el INSERT ... ON CONFLICT DO NOTHING devuelve 0 si ya estaba. */
const fakeDb = () => {
  const processed = new Set<string>();
  const tx = {
    $executeRaw: async (_strings: TemplateStringsArray, eventId: string) => {
      if (processed.has(eventId)) return 0;
      processed.add(eventId);
      return 1;
    },
    $queryRaw: async () => [],
  } as unknown as Tx;
  return {
    processed,
    db: {
      $transaction: async <T>(fn: (tx: Tx) => Promise<T>) => fn(tx),
    } as unknown as TransactionalDb,
  };
};

const pipeline = () => {
  const { io, calls } = fakeIo();
  const { logger, entries } = spyLogger();
  const { db, processed } = fakeDb();
  const settled: [string, ...unknown[]][] = [];
  const channel = {
    ack: (...args: unknown[]) => settled.push(['ack', ...args]),
    nack: (...args: unknown[]) => settled.push(['nack', ...args]),
  } as unknown as Channel;
  const definition = {
    queue: 'discordia-notifications.servers',
    exchange: 'discordia.servers',
    routingKeys: SERVERS_ROUTING_KEYS,
    parse: parseServersEvent,
    process: createEventProcessor<ServersEvent>(
      db,
      projectServersEvent,
      createRealtimeNotifier(io, logger),
    ),
    logger,
    retry: { attempts: 1, baseDelayMs: 0 },
  };
  const deliver = (type: string, payload: Record<string, unknown>, eventId?: string) =>
    handleDelivery(channel, delivery(serversMessage(type, payload, eventId), type), definition);
  return { calls, settled, processed, entries, deliver, channel, definition };
};

const notice = [
  'emit',
  [serverRoom(serverId), userRoom(userId)],
  MEMBER_TIMEOUT_CHANGED,
  { serverId, userId },
];

test('the servers queue is bound to both member timeout routing keys', () => {
  assert.ok(SERVERS_ROUTING_KEYS.includes('member.timeout.updated'));
  assert.ok(SERVERS_ROUTING_KEYS.includes('member.timeout.expired'));
  assert.equal(MEMBER_TIMEOUT_CHANGED, 'member.timeout.changed');
});

for (const [label, type, payload] of [
  [
    'updated with until (timed out or replaced)',
    'member.timeout.updated',
    { serverId, userId, until: '2026-11-14T12:10:00.000Z' },
  ],
  ['updated with until null (lifted)', 'member.timeout.updated', { serverId, userId, until: null }],
  ['expired (deferred; may be stale)', 'member.timeout.expired', { serverId, userId }],
] as const) {
  test(`${label} emits member.timeout.changed { serverId, userId } once to the server and user rooms`, async () => {
    const p = pipeline();
    await p.deliver(type, payload);
    // Sin until: es solo un aviso, el cliente vuelve a pedir el estado.
    assert.deepEqual(p.calls, [notice]);
    assert.equal(p.settled.length, 1);
    assert.equal(p.settled[0]?.[0], 'ack');
  });
}

test('a repeated eventId is acked but not re-emitted', async () => {
  const p = pipeline();
  const eventId = randomUUID();
  await p.deliver('member.timeout.updated', { serverId, userId, until: null }, eventId);
  await p.deliver('member.timeout.updated', { serverId, userId, until: null }, eventId);
  assert.deepEqual(p.calls, [notice]);
  assert.deepEqual(
    p.settled.map(([action]) => action),
    ['ack', 'ack'],
  );
});

test('invalid payloads are dead-lettered without emitting nor stopping the consumer', async () => {
  const p = pipeline();
  for (const body of [
    'not json',
    serversMessage('member.timeout.updated', { serverId: 'nope', userId }),
    serversMessage('member.timeout.expired', { serverId }),
    { type: 'member.timeout.updated', payload: { serverId, userId } },
  ]) {
    await handleDelivery(
      p.channel,
      delivery(body, typeof body === 'string' ? 'member.timeout.updated' : String(body.type)),
      p.definition,
    );
  }
  assert.deepEqual(p.calls, []);
  assert.equal(p.settled.length, 4);
  assert.ok(p.settled.every(([action, , , requeue]) => action === 'nack' && requeue === false));

  // El consumidor sigue procesando lo que viene después.
  await p.deliver('member.timeout.expired', { serverId, userId });
  assert.deepEqual(p.calls, [notice]);
});

test('with a real Socket.IO server a socket in both rooms receives the notice exactly once', async (t) => {
  const http = createServer();
  const io = new Server(http);
  const other = randomUUID();
  io.on('connection', (socket) => {
    const rooms = socket.handshake.auth.rooms as string[];
    void socket.join(rooms);
    socket.emit('joined');
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => io.close(() => resolve())));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const client = (rooms: string[]) => {
    const socket = connectClient(url, { auth: { rooms }, transports: ['websocket'] });
    const received: unknown[] = [];
    socket.on(MEMBER_TIMEOUT_CHANGED, (payload) => received.push(payload));
    const ready = new Promise<void>((resolve) => socket.once('joined', () => resolve()));
    t.after(() => socket.close());
    return { received, ready };
  };
  const affected = client([userRoom(userId), serverRoom(serverId)]); // miembro conectado
  const handshaking = client([userRoom(userId)]); // todavía sin la room del servidor
  const moderator = client([userRoom(other), serverRoom(serverId)]);
  const outsider = client([userRoom(randomUUID()), serverRoom(randomUUID())]);
  await Promise.all([affected.ready, handshaking.ready, moderator.ready, outsider.ready]);

  const { logger } = spyLogger();
  createRealtimeNotifier(io, logger).publish([
    { type: 'member.timeout.changed', serverId, userId },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.deepEqual(affected.received, [{ serverId, userId }]);
  assert.deepEqual(handshaking.received, [{ serverId, userId }]);
  assert.deepEqual(moderator.received, [{ serverId, userId }]);
  assert.deepEqual(outsider.received, []);
});

test('a failing emit is logged and does not throw', () => {
  const { io } = fakeIo({ fail: true });
  const { logger, entries } = spyLogger();
  createRealtimeNotifier(io, logger).publish([
    { type: 'member.timeout.changed', serverId, userId },
  ]);
  assert.equal(entries[0]?.[0], 'warn');
  assert.equal(entries[0]?.[1].event, MEMBER_TIMEOUT_CHANGED);
});
