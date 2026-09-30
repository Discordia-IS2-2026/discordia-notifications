import type { Channel, ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';

import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import { declareQueueWithDlq } from '../infra/rabbitmq/topology.js';

export const EXAMPLE_QUEUE = 'discordia-notifications.example-message-created';
const ROUTING_KEY = 'message.created';

const stringField = (event: Record<string, unknown>, name: string): string | undefined =>
  typeof event[name] === 'string' ? event[name] : undefined;

/**
 * Solo loguea: no hay lógica de negocio todavía. Ackea los eventos válidos y
 * manda a la DLQ (nack sin requeue) los que no son JSON o no traen eventId.
 * No loguea `content` (datos del usuario).
 */
export const handleExampleMessage = (
  channel: Channel,
  msg: ConsumeMessage,
  logger: Logger,
): void => {
  let event: unknown;
  try {
    event = JSON.parse(msg.content.toString('utf8'));
  } catch {
    event = undefined;
  }

  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    logger.warn(
      { routingKey: msg.fields.routingKey },
      'example consumer: malformed event, dead-lettering',
    );
    channel.nack(msg, false, false);
    return;
  }

  const fields = event as Record<string, unknown>;
  const eventId = stringField(fields, 'eventId');
  if (!eventId) {
    logger.warn(
      { routingKey: msg.fields.routingKey },
      'example consumer: missing eventId, dead-lettering',
    );
    channel.nack(msg, false, false);
    return;
  }

  logger.info(
    {
      eventId,
      routingKey: msg.fields.routingKey,
      channelId: stringField(fields, 'channelId'),
      messageId: stringField(fields, 'messageId'),
      authorId: stringField(fields, 'authorId'),
    },
    'example consumer: message.created received',
  );
  channel.ack(msg);
};

/**
 * Consumidor de ejemplo (EXAMPLE_CONSUMER_ENABLED=true). Declara una cola
 * durable: si se activa y después se desactiva, la cola sigue bindeada y
 * acumulando mensajes hasta que se borre a mano.
 */
export const exampleMessageCreatedConsumer =
  (exchange: string, logger: Logger): ChannelSetup =>
  async (channel) => {
    await declareQueueWithDlq(channel, {
      queue: EXAMPLE_QUEUE,
      exchange,
      routingKeys: [ROUTING_KEY],
    });
    await channel.consume(
      EXAMPLE_QUEUE,
      (msg) => {
        if (msg) handleExampleMessage(channel, msg, logger);
      },
      { noAck: false },
    );
    logger.info(
      { queue: EXAMPLE_QUEUE, exchange, routingKey: ROUTING_KEY },
      'example consumer ready',
    );
  };
