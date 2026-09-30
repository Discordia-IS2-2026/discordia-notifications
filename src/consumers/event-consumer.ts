import type { Channel, ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';

import type { EventParser } from '../events/parse.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import { declareQueueWithDlq } from '../infra/rabbitmq/topology.js';
import type { EventProcessor } from './event-processor.js';

export interface RetryPolicy {
  /** Intentos totales de procesar un evento antes de mandarlo a la DLQ. */
  attempts: number;
  /** Espera antes del segundo intento; se duplica en cada reintento. */
  baseDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 200 };

export interface EventConsumerDefinition<E extends { eventId: string }> {
  queue: string;
  exchange: string;
  routingKeys: readonly string[];
  parse: EventParser<E>;
  process: EventProcessor<E>;
  logger: Logger;
  retry?: RetryPolicy;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * ack/nack sobre un channel que se cerró (reconexión, apagado) tira: el mensaje
 * sin confirmar vuelve a la cola y la reentrega se descarta como duplicada si
 * la transacción ya había commiteado.
 */
const settle = (logger: Logger, action: () => void): void => {
  try {
    action();
  } catch (error) {
    logger.warn({ err: error }, 'could not ack/nack (channel closed); the broker will redeliver');
  }
};

/**
 * Procesa una entrega:
 * - inválida (JSON, schema o tipo desconocido): error permanente, warn + DLQ;
 * - válida: la procesa y ackea DESPUÉS del commit;
 * - si el procesamiento falla (base caída, timeout): reintenta en proceso con
 *   backoff exponencial y, agotados los intentos, error + DLQ.
 * Solo se loguean tipo y eventId: nunca el contenido del evento.
 */
export const handleDelivery = async <E extends { eventId: string }>(
  channel: Channel,
  msg: ConsumeMessage,
  definition: EventConsumerDefinition<E>,
): Promise<void> => {
  const { queue, logger } = definition;
  const retry = definition.retry ?? DEFAULT_RETRY;
  const sleep = definition.sleep ?? defaultSleep;
  const type = msg.fields.routingKey;

  const parsed = definition.parse(type, msg.content);
  if (!parsed.ok) {
    logger.warn(
      { queue, type, eventId: parsed.eventId, reason: parsed.reason },
      'invalid event, dead-lettering',
    );
    settle(logger, () => channel.nack(msg, false, false));
    return;
  }

  const { eventId } = parsed.event;
  for (let attempt = 1; ; attempt++) {
    try {
      const outcome = await definition.process(parsed.event);
      if (outcome === 'applied') {
        logger.info({ queue, type, eventId }, 'event applied');
      } else {
        logger.debug(
          { queue, type, eventId, outcome },
          outcome === 'duplicate' ? 'duplicate event ignored' : 'out-of-order event ignored',
        );
      }
      settle(logger, () => channel.ack(msg));
      return;
    } catch (error) {
      if (attempt >= retry.attempts) {
        logger.error(
          { err: error, queue, type, eventId, attempts: attempt },
          'event processing failed after retries, dead-lettering',
        );
        settle(logger, () => channel.nack(msg, false, false));
        return;
      }
      const delayMs = retry.baseDelayMs * 2 ** (attempt - 1);
      logger.warn(
        { err: error, queue, type, eventId, attempt, delayMs },
        'event processing failed, retrying',
      );
      await sleep(delayMs);
    }
  }
};

/**
 * Declara la cola propia (durable, con DLQ) bindeada a sus routing keys y
 * consume con ack manual. Se registra con RabbitMQConnection#addSetup para que
 * se recree en cada reconexión; el prefetch del channel lo fija la conexión.
 */
export const createEventConsumer =
  <E extends { eventId: string }>(definition: EventConsumerDefinition<E>): ChannelSetup =>
  async (channel) => {
    const { queue, exchange, routingKeys, logger } = definition;
    await declareQueueWithDlq(channel, { queue, exchange, routingKeys });
    await channel.consume(
      queue,
      (msg) => {
        if (msg) void handleDelivery(channel, msg, definition);
      },
      { noAck: false },
    );
    logger.info({ queue, exchange, routingKeys }, 'event consumer ready');
  };
