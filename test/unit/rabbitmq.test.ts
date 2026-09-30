import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Channel, ConsumeMessage, connect } from 'amqplib';
import type { Logger } from 'pino';
import {
  EXAMPLE_QUEUE,
  exampleMessageCreatedConsumer,
  handleExampleMessage,
} from '../../src/consumers/example-message-created.consumer.js';
import { RabbitMQConnection } from '../../src/infra/rabbitmq/connection.js';
import { DEAD_LETTER_EXCHANGE, declareQueueWithDlq } from '../../src/infra/rabbitmq/topology.js';
import { loggerFor } from '../../src/logging/logger.js';

const logger = loggerFor('test');

type FakeChannel = EventEmitter & {
  prefetchCount?: number;
  closed: boolean;
  prefetch: (count: number) => Promise<void>;
  close: () => Promise<void>;
};

type FakeModel = EventEmitter & {
  closed: boolean;
  channels: FakeChannel[];
  createChannel: () => Promise<FakeChannel>;
  close: () => Promise<void>;
};

const fakeModel = (): FakeModel => {
  const model = Object.assign(new EventEmitter(), {
    closed: false,
    channels: [] as FakeChannel[],
    createChannel: async () => {
      const channel: FakeChannel = Object.assign(new EventEmitter(), {
        closed: false,
        prefetch: async (count: number) => {
          channel.prefetchCount = count;
        },
        close: async () => {
          channel.closed = true;
        },
      });
      model.channels.push(channel);
      return channel;
    },
    close: async () => {
      if (model.closed) return;
      model.closed = true;
      model.emit('close');
    },
  });
  return model;
};

const fakeConnector = (outcomes: Array<'ok' | 'fail'> = []) => {
  const models: FakeModel[] = [];
  let calls = 0;
  const connector = (async () => {
    const outcome = outcomes[calls++] ?? 'ok';
    if (outcome === 'fail') throw new Error('ECONNREFUSED');
    const model = fakeModel();
    models.push(model);
    return model;
  }) as unknown as typeof connect;
  return { connector, models, calls: () => calls };
};

const waitFor = async (condition: () => boolean, timeoutMs = 1000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

const fastOptions = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 5 };

test('start connects, sets prefetch and applies every registered setup', async (t) => {
  const { connector, models } = fakeConnector();
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  t.after(() => connection.close());
  const applied: Channel[] = [];
  await connection.addSetup(async (channel) => {
    applied.push(channel);
  });

  assert.equal(connection.isConnected(), false);
  await connection.start();
  await connection.start(); // idempotente

  assert.equal(models.length, 1);
  assert.equal(connection.isConnected(), true);
  assert.equal(models[0]?.channels[0]?.prefetchCount, 10);
  assert.equal(applied.length, 1);

  // Un setup agregado con la conexión abierta se aplica en el momento.
  await connection.addSetup(async (channel) => {
    applied.push(channel);
  });
  assert.equal(applied.length, 2);
});

test('ping opens and closes a real channel and fails while disconnected', async () => {
  const { connector, models } = fakeConnector();
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });

  await assert.rejects(connection.ping(), { message: 'RabbitMQ is not connected' });
  await connection.start();
  await connection.ping();

  const pingChannel = models[0]?.channels[1];
  assert.equal(pingChannel?.closed, true);

  await connection.close();
  await assert.rejects(connection.ping(), { message: 'RabbitMQ is not connected' });
});

test('start does not throw when the broker is down and keeps retrying', async (t) => {
  const { connector, calls } = fakeConnector(['fail', 'fail', 'ok']);
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  t.after(() => connection.close());
  let setups = 0;
  await connection.addSetup(async () => {
    setups++;
  });

  await connection.start();
  assert.equal(connection.isConnected(), false);

  await waitFor(() => connection.isConnected());
  assert.equal(calls(), 3);
  assert.equal(setups, 1);
});

test('a dropped connection reconnects and re-applies the topology', async (t) => {
  const { connector, models } = fakeConnector();
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  t.after(() => connection.close());
  let setups = 0;
  await connection.addSetup(async () => {
    setups++;
  });
  await connection.start();

  models[0]?.emit('error', new Error('connection reset'));
  await models[0]?.close();
  assert.equal(connection.isConnected(), false);

  await waitFor(() => connection.isConnected());
  assert.equal(models.length, 2);
  assert.equal(setups, 2);
});

test('a channel closed by the broker tears down the connection to rebuild it', async (t) => {
  const { connector, models } = fakeConnector();
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  t.after(() => connection.close());
  await connection.start();

  const channel = models[0]?.channels[0];
  channel?.emit('error', new Error('PRECONDITION_FAILED'));
  channel?.emit('close');

  await waitFor(() => models.length === 2 && connection.isConnected());
  assert.equal(models[0]?.closed, true);
});

test('a failing setup closes the connection and retries', async (t) => {
  const { connector, models } = fakeConnector();
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  t.after(() => connection.close());
  let attempts = 0;
  await connection.addSetup(async () => {
    attempts++;
    if (attempts === 1) throw new Error('queue declared with different arguments');
  });

  await connection.start();

  await waitFor(() => connection.isConnected());
  assert.equal(attempts, 2);
  assert.equal(models[0]?.closed, true);
});

test('close stops reconnecting and closes the connection', async () => {
  const { connector, models, calls } = fakeConnector(['ok']);
  const connection = new RabbitMQConnection('amqp://test', logger, { ...fastOptions, connector });
  await connection.start();

  await connection.close();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(models[0]?.closed, true);
  assert.equal(connection.isConnected(), false);
  assert.equal(calls(), 1);
});

test('close cancels a pending reconnection and tolerates close errors', async () => {
  const { connector, calls } = fakeConnector(['fail']);
  const connection = new RabbitMQConnection('amqp://test', logger, {
    connector,
    initialReconnectDelayMs: 10_000,
  });
  await connection.start();
  await connection.close();
  assert.equal(calls(), 1);

  const brokenModel = Object.assign(fakeModel(), {
    close: async () => {
      throw new Error('already closed');
    },
  });
  const failingClose = new RabbitMQConnection('amqp://test', logger, {
    connector: (async () => brokenModel) as unknown as typeof connect,
  });
  await failingClose.start();
  await failingClose.close();
  assert.equal(failingClose.isConnected(), false);
});

test('a connection that opens after close() is closed immediately', async () => {
  const model = fakeModel();
  let release!: () => void;
  const connector = (() =>
    new Promise((resolve) => {
      release = () => resolve(model);
    })) as unknown as typeof connect;
  const connection = new RabbitMQConnection('amqp://test', logger, { connector });

  const starting = connection.start();
  await connection.close();
  release();
  await starting;

  assert.equal(model.closed, true);
  assert.equal(connection.isConnected(), false);
});

type Call = [string, ...unknown[]];

const recordingChannel = () => {
  const calls: Call[] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return {};
    };
  const channel = {
    assertExchange: record('assertExchange'),
    assertQueue: record('assertQueue'),
    bindQueue: record('bindQueue'),
    consume: record('consume'),
    ack: (...args: unknown[]) => calls.push(['ack', ...args]),
    nack: (...args: unknown[]) => calls.push(['nack', ...args]),
  } as unknown as Channel;
  return { channel, calls };
};

test('declareQueueWithDlq declares the queue, its DLQ and every binding', async () => {
  const { channel, calls } = recordingChannel();

  const declared = await declareQueueWithDlq(channel, {
    queue: 'discordia-notifications.mentions',
    exchange: 'discordia.messaging',
    routingKeys: ['message.created', 'message.updated'],
  });

  assert.deepEqual(declared, {
    queue: 'discordia-notifications.mentions',
    deadLetterQueue: 'discordia-notifications.mentions.dlq',
  });
  assert.equal(DEAD_LETTER_EXCHANGE, 'discordia.notifications.dlx');
  assert.deepEqual(calls, [
    ['assertExchange', 'discordia.messaging', 'topic', { durable: true }],
    ['assertExchange', 'discordia.notifications.dlx', 'direct', { durable: true }],
    ['assertQueue', 'discordia-notifications.mentions.dlq', { durable: true }],
    [
      'bindQueue',
      'discordia-notifications.mentions.dlq',
      'discordia.notifications.dlx',
      'discordia-notifications.mentions',
    ],
    [
      'assertQueue',
      'discordia-notifications.mentions',
      {
        durable: true,
        deadLetterExchange: 'discordia.notifications.dlx',
        deadLetterRoutingKey: 'discordia-notifications.mentions',
      },
    ],
    ['bindQueue', 'discordia-notifications.mentions', 'discordia.messaging', 'message.created'],
    ['bindQueue', 'discordia-notifications.mentions', 'discordia.messaging', 'message.updated'],
  ]);
});

const message = (body: string, routingKey = 'message.created') =>
  ({ content: Buffer.from(body), fields: { routingKey } }) as unknown as ConsumeMessage;

const spyLogger = () => {
  const entries: Array<[string, unknown]> = [];
  const log = (level: string) => (context: unknown) => entries.push([level, context]);
  return {
    entries,
    logger: { info: log('info'), warn: log('warn') } as unknown as Logger,
  };
};

test('example consumer acks valid events and logs metadata without the content', () => {
  const { channel, calls } = recordingChannel();
  const { entries, logger: spy } = spyLogger();
  const msg = message(
    JSON.stringify({
      eventId: 'e-1',
      type: 'message.created',
      channelId: 'c-1',
      messageId: 'm-1',
      authorId: 'u-1',
      content: 'private text',
    }),
  );

  handleExampleMessage(channel, msg, spy);

  assert.deepEqual(calls, [['ack', msg]]);
  assert.deepEqual(entries, [
    [
      'info',
      {
        eventId: 'e-1',
        routingKey: 'message.created',
        channelId: 'c-1',
        messageId: 'm-1',
        authorId: 'u-1',
      },
    ],
  ]);
});

test('example consumer dead-letters malformed events', () => {
  for (const body of ['not json', '[]', 'null', JSON.stringify({ channelId: 'c-1' })]) {
    const { channel, calls } = recordingChannel();
    const { entries, logger: spy } = spyLogger();
    const msg = message(body);

    handleExampleMessage(channel, msg, spy);

    assert.deepEqual(calls, [['nack', msg, false, false]], body);
    assert.equal(entries[0]?.[0], 'warn');
  }
});

test('example consumer setup declares its queue and consumes with manual ack', async () => {
  const { channel, calls } = recordingChannel();

  await exampleMessageCreatedConsumer('discordia.messaging', logger)(channel);

  const consume = calls.find(([name]) => name === 'consume');
  assert.equal(consume?.[1], EXAMPLE_QUEUE);
  assert.deepEqual(consume?.[3], { noAck: false });
  assert.ok(
    calls.some(
      (call) =>
        call[0] === 'bindQueue' &&
        call[1] === EXAMPLE_QUEUE &&
        call[2] === 'discordia.messaging' &&
        call[3] === 'message.created',
    ),
  );

  const onMessage = consume?.[2] as (msg: ConsumeMessage | null) => void;
  onMessage(null); // consumer cancelado por el broker: se ignora
  const msg = message(JSON.stringify({ eventId: 'e-2' }));
  onMessage(msg);
  assert.deepEqual(calls.at(-1), ['ack', msg]);
});
