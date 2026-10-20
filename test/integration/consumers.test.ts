import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connect } from 'amqplib';
import { messagingConsumer } from '../../src/consumers/messaging.consumer.js';
import { serversConsumer } from '../../src/consumers/servers.consumer.js';
import { config } from '../../src/config/index.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { RabbitMQConnection } from '../../src/infra/rabbitmq/connection.js';
import { loggerFor } from '../../src/logging/logger.js';

// Requiere PostgreSQL (migrado) y RabbitMQ reales. Usa exchanges y colas
// temporales propias: no compite con un discordia-notifications corriendo ni
// recibe eventos reales de servers/messaging.

const logger = loggerFor('consumers-integration');

const waitFor = async <T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 5000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

test('consumers against real RabbitMQ and PostgreSQL', async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const serversExchange = `test.discordia.servers.${suffix}`;
  const messagingExchange = `test.discordia.messaging.${suffix}`;
  const serversQueue = `discordia-notifications.test-servers-${suffix}`;
  const messagingQueue = `discordia-notifications.test-messaging-${suffix}`;

  const connection = new RabbitMQConnection(config.rabbitmq.url, logger);
  await connection.addSetup(
    serversConsumer({ db: prisma, exchange: serversExchange, queue: serversQueue, logger }),
  );
  await connection.addSetup(
    messagingConsumer({
      db: prisma,
      exchange: messagingExchange,
      queue: messagingQueue,
      logger,
      retry: { attempts: 1, baseDelayMs: 1 },
    }),
  );
  await connection.start();
  assert.equal(connection.isConnected(), true, 'RabbitMQ must be reachable at RABBITMQ_URL');

  const publisherConnection = await connect(config.rabbitmq.url);
  const publisher = await publisherConnection.createChannel();
  const publish = (exchange: string, routingKey: string, body: unknown) =>
    publisher.publish(
      exchange,
      routingKey,
      Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
      { persistent: true, contentType: 'application/json' },
    );

  const ids = { channels: [] as string[], servers: [] as string[], events: [] as string[] };
  t.after(async () => {
    await connection.close();
    for (const queue of [serversQueue, messagingQueue]) {
      await publisher.deleteQueue(queue);
      await publisher.deleteQueue(`${queue}.dlq`);
    }
    await publisher.deleteExchange(serversExchange);
    await publisher.deleteExchange(messagingExchange);
    await publisherConnection.close();
    await prisma.channel.deleteMany({ where: { channelId: { in: ids.channels } } });
    await prisma.readState.deleteMany({ where: { channelId: { in: ids.channels } } });
    await prisma.mention.deleteMany({ where: { channelId: { in: ids.channels } } });
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: ids.servers } } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: ids.events } } });
    await disconnectPrisma();
  });

  await t.test('a valid message.created ends up in channels and read_states', async () => {
    const channelId = randomUUID();
    const authorId = randomUUID();
    const mentionedId = randomUUID();
    const eventId = randomUUID();
    ids.channels.push(channelId);
    ids.events.push(eventId);

    publish(messagingExchange, 'message.created', {
      eventId,
      type: 'message.created',
      channelId,
      bucket: 202609,
      messageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
      authorId,
      // Con servidor conocido: sin él no se guardan menciones (canal no notificable).
      serverId: randomUUID(),
      content: 'no se persiste',
      mentions: [mentionedId],
      edited: false,
      deleted: false,
      createdAt: '2026-09-30T12:00:00.000Z',
      clientMsgId: randomUUID(),
    });

    const channel = await waitFor(() => prisma.channel.findUnique({ where: { channelId } }));
    assert.equal(channel.lastMessageId, '6c3a1b40-9e7a-11f0-8de9-0242ac120002');
    const readState = await waitFor(() =>
      prisma.readState.findUnique({ where: { userId_channelId: { userId: authorId, channelId } } }),
    );
    assert.equal(readState.lastReadAt.toISOString(), '2026-09-30T12:00:00.000Z');
    const mention = await waitFor(() =>
      prisma.mention.findUnique({
        where: {
          userId_messageId: {
            userId: mentionedId,
            messageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
          },
        },
      }),
    );
    assert.equal(mention.channelId, channelId);
    assert.equal(mention.authorId, authorId);
    assert.ok(await prisma.processedEvent.findUnique({ where: { eventId } }));
  });

  await t.test('a valid servers envelope is applied from its payload', async () => {
    const serverId = randomUUID();
    const eventId = randomUUID();
    ids.servers.push(serverId);
    ids.events.push(eventId);
    const payload = { serverId, deletedBy: randomUUID(), deletedAt: '2026-09-30T13:00:00.000Z' };

    publish(serversExchange, 'server.deleted', {
      ...payload,
      eventId,
      type: 'server.deleted',
      occurredAt: payload.deletedAt,
      payload,
    });

    const row = await waitFor(() => prisma.deletedServer.findUnique({ where: { serverId } }));
    assert.equal(row.deletedAt.toISOString(), payload.deletedAt);
  });

  await t.test('invalid events end up in the DLQ', async () => {
    publish(messagingExchange, 'message.created', '{not json');
    publish(serversExchange, 'membership.added', {
      eventId: randomUUID(),
      type: 'membership.added',
      // Sin `payload`: los datos en la raíz no alcanzan.
      serverId: randomUUID(),
      userId: randomUUID(),
      joinedAt: '2026-09-30T12:00:00.000Z',
    });

    for (const queue of [messagingQueue, serversQueue]) {
      const dlq = `${queue}.dlq`;
      await waitFor(async () => (await publisher.checkQueue(dlq)).messageCount === 1);
      const dead = await publisher.get(dlq, { noAck: true });
      assert.ok(dead, `${dlq} must hold the rejected message`);
      assert.equal(dead.properties.headers?.['x-death']?.[0]?.reason, 'rejected');
      assert.equal((await publisher.checkQueue(queue)).messageCount, 0);
    }
  });
});
