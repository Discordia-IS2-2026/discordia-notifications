import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Channel, ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import { createEventConsumer, handleDelivery } from '../../src/consumers/event-consumer.js';
import type { EventConsumerDefinition } from '../../src/consumers/event-consumer.js';
import type { ProcessOutcome } from '../../src/consumers/event-processor.js';
import {
  MESSAGING_QUEUE,
  MESSAGING_ROUTING_KEYS,
  messagingConsumer,
} from '../../src/consumers/messaging.consumer.js';
import {
  SERVERS_QUEUE,
  SERVERS_ROUTING_KEYS,
  serversConsumer,
} from '../../src/consumers/servers.consumer.js';
import { parseMessagingEvent } from '../../src/events/parse.js';
import type { MessageCreatedEvent } from '../../src/events/schemas.js';
import type { TransactionalDb } from '../../src/consumers/event-processor.js';
import { createEventProcessor } from '../../src/consumers/event-processor.js';
import type { Tx } from '../../src/projections/projections.js';
import { createRealtimeNotifier } from '../../src/realtime/notifier.js';
import { fakeIo } from '../helpers/fake-io.js';

type Call = [string, ...unknown[]];

const fakeChannel = (options: { failSettle?: boolean } = {}) => {
  const calls: Call[] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return {};
    };
  const settle =
    (name: string) =>
    (...args: unknown[]) => {
      if (options.failSettle) throw new Error('Channel closed');
      calls.push([name, ...args]);
    };
  const channel = {
    assertExchange: record('assertExchange'),
    assertQueue: record('assertQueue'),
    bindQueue: record('bindQueue'),
    consume: record('consume'),
    ack: settle('ack'),
    nack: settle('nack'),
  } as unknown as Channel;
  return { channel, calls };
};

const spyLogger = () => {
  const entries: Array<[string, Record<string, unknown>, string]> = [];
  const log = (level: string) => (context: Record<string, unknown>, message: string) =>
    entries.push([level, context, message]);
  const logger = {
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    debug: log('debug'),
  } as unknown as Logger;
  return { entries, logger };
};

const delivery = (body: unknown, routingKey = 'message.created') =>
  ({
    content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    fields: { routingKey },
  }) as unknown as ConsumeMessage;

const validMessage = () => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId: randomUUID(),
  messageId: randomUUID(),
  authorId: randomUUID(),
  content: 'no se loguea',
  createdAt: '2026-09-30T12:00:00.000Z',
});

const definition = (
  process: (event: MessageCreatedEvent) => Promise<ProcessOutcome>,
  logger: Logger,
): EventConsumerDefinition<MessageCreatedEvent> => {
  const sleeps: number[] = [];
  return Object.assign(
    {
      queue: 'discordia-notifications.test',
      exchange: 'discordia.messaging',
      routingKeys: ['message.created'],
      parse: parseMessagingEvent,
      process,
      logger,
      retry: { attempts: 3, baseDelayMs: 10 },
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    },
    { sleeps },
  );
};

test('an applied event is acked after processing and logged at info without content', async () => {
  const { channel, calls } = fakeChannel();
  const { entries, logger } = spyLogger();
  const body = validMessage();
  const msg = delivery(body);
  const order: string[] = [];

  await handleDelivery(
    channel,
    msg,
    definition(async () => {
      order.push('processed');
      assert.equal(calls.length, 0, 'must not ack before the transaction commits');
      return 'applied';
    }, logger),
  );

  assert.deepEqual(order, ['processed']);
  assert.deepEqual(calls, [['ack', msg]]);
  assert.deepEqual(entries, [
    [
      'info',
      { queue: 'discordia-notifications.test', type: 'message.created', eventId: body.eventId },
      'event applied',
    ],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /no se loguea/);
});

test('duplicate and out-of-order events are acked and logged at debug', async () => {
  for (const outcome of ['duplicate', 'ignored'] as const) {
    const { channel, calls } = fakeChannel();
    const { entries, logger } = spyLogger();
    const msg = delivery(validMessage());

    await handleDelivery(
      channel,
      msg,
      definition(async () => outcome, logger),
    );

    assert.deepEqual(calls, [['ack', msg]]);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.[0], 'debug');
    assert.equal(entries[0]?.[1].outcome, outcome);
  }
});

test('invalid events go to the DLQ without processing', async () => {
  for (const body of ['{not json', { ...validMessage(), channelId: 'x' }]) {
    const { channel, calls } = fakeChannel();
    const { entries, logger } = spyLogger();
    const msg = delivery(body);
    let processed = false;

    await handleDelivery(
      channel,
      msg,
      definition(async () => {
        processed = true;
        return 'applied';
      }, logger),
    );

    assert.equal(processed, false);
    assert.deepEqual(calls, [['nack', msg, false, false]]);
    assert.equal(entries[0]?.[0], 'warn');
    assert.equal(entries[0]?.[2], 'invalid event, dead-lettering');
  }
});

test('unknown routing keys are permanent errors', async () => {
  const { channel, calls } = fakeChannel();
  const { entries, logger } = spyLogger();
  const msg = delivery(validMessage(), 'message.updated');

  await handleDelivery(
    channel,
    msg,
    definition(async () => 'applied', logger),
  );

  assert.deepEqual(calls, [['nack', msg, false, false]]);
  assert.equal(entries[0]?.[1].reason, 'unknown event type "message.updated"');
});

test('transient failures are retried with exponential backoff before acking', async () => {
  const { channel, calls } = fakeChannel();
  const { entries, logger } = spyLogger();
  const msg = delivery(validMessage());
  let attempts = 0;
  const def = definition(async () => {
    attempts++;
    if (attempts < 3) throw new Error('database is down');
    return 'applied';
  }, logger);

  await handleDelivery(channel, msg, def);

  assert.equal(attempts, 3);
  assert.deepEqual(def.sleeps, [10, 20]);
  assert.deepEqual(calls, [['ack', msg]]);
  assert.deepEqual(
    entries.map(([level]) => level),
    ['warn', 'warn', 'info'],
  );
});

test('an event that keeps failing is dead-lettered after the last attempt', async () => {
  const { channel, calls } = fakeChannel();
  const { entries, logger } = spyLogger();
  const msg = delivery(validMessage());
  let attempts = 0;
  const def = definition(async () => {
    attempts++;
    throw new Error('timeout');
  }, logger);

  await handleDelivery(channel, msg, def);

  assert.equal(attempts, 3);
  assert.deepEqual(calls, [['nack', msg, false, false]]);
  const last = entries.at(-1);
  assert.equal(last?.[0], 'error');
  assert.equal(last?.[1].attempts, 3);
});

test('an ack on a closed channel is logged instead of crashing', async () => {
  const { channel } = fakeChannel({ failSettle: true });
  const { entries, logger } = spyLogger();

  await handleDelivery(
    channel,
    delivery(validMessage()),
    definition(async () => 'applied', logger),
  );
  await handleDelivery(
    channel,
    delivery('{bad'),
    definition(async () => 'applied', logger),
  );

  assert.equal(entries.filter(([, , message]) => message.includes('could not ack/nack')).length, 2);
});

test('the default retry policy and sleep are used when none is given', async () => {
  const { channel, calls } = fakeChannel();
  const { logger } = spyLogger();
  const msg = delivery(validMessage());
  let attempts = 0;
  const started = Date.now();

  await handleDelivery(channel, msg, {
    queue: 'q',
    exchange: 'x',
    routingKeys: ['message.created'],
    parse: parseMessagingEvent,
    process: async () => {
      attempts++;
      if (attempts === 1) throw new Error('blip');
      return 'applied';
    },
    logger,
  });

  assert.equal(attempts, 2);
  assert.ok(Date.now() - started >= 150, 'waits the default base delay (200ms)');
  assert.deepEqual(calls, [['ack', msg]]);
});

test('createEventConsumer declares the queue with its DLQ and consumes with manual ack', async () => {
  const { channel, calls } = fakeChannel();
  const { logger } = spyLogger();

  await createEventConsumer(definition(async () => 'applied', logger))(channel);

  assert.ok(
    calls.some(
      ([name, queue, exchange, key]) =>
        name === 'bindQueue' &&
        queue === 'discordia-notifications.test' &&
        exchange === 'discordia.messaging' &&
        key === 'message.created',
    ),
  );
  const consume = calls.find(([name]) => name === 'consume');
  assert.equal(consume?.[1], 'discordia-notifications.test');
  assert.deepEqual(consume?.[3], { noAck: false });

  const onMessage = consume?.[2] as (msg: ConsumeMessage | null) => void;
  onMessage(null); // cancelación del consumer por el broker: se ignora
  const msg = delivery(validMessage());
  onMessage(msg);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['ack', msg]);
});

test('servers and messaging consumers bind their own queues to the expected routing keys', async () => {
  const { logger } = spyLogger();
  const db = {} as TransactionalDb;

  const cases = [
    {
      setup: serversConsumer({ db, exchange: 'discordia.servers', logger }),
      queue: SERVERS_QUEUE,
      exchange: 'discordia.servers',
      keys: SERVERS_ROUTING_KEYS,
    },
    {
      setup: messagingConsumer({ db, exchange: 'discordia.messaging', logger }),
      queue: MESSAGING_QUEUE,
      exchange: 'discordia.messaging',
      keys: MESSAGING_ROUTING_KEYS,
    },
  ];

  assert.equal(SERVERS_QUEUE, 'discordia-notifications.servers');
  assert.equal(MESSAGING_QUEUE, 'discordia-notifications.messaging');
  assert.deepEqual(
    [...SERVERS_ROUTING_KEYS],
    [
      'membership.added',
      'membership.revoked',
      'server.deleted',
      'channel.deleted',
      'server.suspended',
      'server.reactivated',
      'server.updated',
      'report.created',
      'report.resolved',
      'member.timeout.updated',
      'member.timeout.expired',
      'ownership.transfer.requested',
      'ownership.transfer.rejected',
      'ownership.transfer.cancelled',
      'ownership.transferred',
    ],
  );
  // Solo dm.created de los DMs: dm.updated, dm.deleted y dm.reaction.* traen content.
  // message.deleted (H-11) solo trae ids: content viene vacío.
  assert.deepEqual(
    [...MESSAGING_ROUTING_KEYS],
    ['message.created', 'message.deleted', 'dm.created'],
  );

  for (const { setup, queue, exchange, keys } of cases) {
    const { channel, calls } = fakeChannel();
    await setup(channel);
    const bindings = calls
      .filter(
        ([name, target, source]) => name === 'bindQueue' && target === queue && source === exchange,
      )
      .map(([, , , key]) => key);
    assert.deepEqual(bindings, [...keys]);
  }
});

test('a failing realtime emit after the commit still acks the delivery', async () => {
  const { channel, calls } = fakeChannel();
  const { entries, logger } = spyLogger();
  const { io } = fakeIo({ fail: true });
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) =>
      fn({ $executeRaw: async () => 1 } as unknown as Tx),
  } as unknown as TransactionalDb;
  const process = createEventProcessor<MessageCreatedEvent>(
    db,
    async (_tx, event) => ({
      changed: 1,
      effects: [
        {
          type: 'channel.activity',
          serverId: randomUUID(),
          channelId: event.channelId,
          lastMessageId: event.messageId,
          lastMessageAt: event.createdAt,
          authorId: event.authorId,
        },
      ],
    }),
    createRealtimeNotifier(io, logger),
  );
  const msg = delivery(validMessage());

  await handleDelivery(channel, msg, definition(process, logger));

  assert.deepEqual(calls, [['ack', msg]]);
  assert.deepEqual(
    entries.map(([level, context]) => [level, context.event ?? context.type]),
    [
      ['warn', 'channel.activity'],
      ['info', 'message.created'],
    ],
  );
});
