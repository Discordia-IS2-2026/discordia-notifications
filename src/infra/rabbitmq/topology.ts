import type { Channel } from 'amqplib';

/** Dead-letter exchange propio del servicio. Cada cola rutea sus rechazos con su propio nombre. */
export const DEAD_LETTER_EXCHANGE = 'discordia.notifications.dlx';

export interface QueueBinding {
  /** Nombre de la cola propia, prefijado con el servicio: `discordia-notifications.<proposito>`. */
  queue: string;
  /** Exchange topic de origen (ej. discordia.messaging, discordia.servers). */
  exchange: string;
  routingKeys: readonly string[];
}

export interface DeclaredQueue {
  queue: string;
  deadLetterQueue: string;
}

/**
 * Declara una cola durable propia bindeada a `exchange` por cada routing key,
 * con su DLQ: los mensajes rechazados con nack(requeue=false) van a
 * `discordia.notifications.dlx` (direct) con routing key = nombre de la cola,
 * y de ahí a `<queue>.dlq`. Idempotente: se puede correr en cada reconexión.
 *
 * Declarar el exchange de origen con los mismos argumentos que su dueño
 * (topic, durable) es un no-op si ya existe.
 */
export const declareQueueWithDlq = async (
  channel: Channel,
  { queue, exchange, routingKeys }: QueueBinding,
): Promise<DeclaredQueue> => {
  const deadLetterQueue = `${queue}.dlq`;

  await channel.assertExchange(exchange, 'topic', { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'direct', { durable: true });

  await channel.assertQueue(deadLetterQueue, { durable: true });
  await channel.bindQueue(deadLetterQueue, DEAD_LETTER_EXCHANGE, queue);

  await channel.assertQueue(queue, {
    durable: true,
    deadLetterExchange: DEAD_LETTER_EXCHANGE,
    deadLetterRoutingKey: queue,
  });
  for (const routingKey of routingKeys) {
    await channel.bindQueue(queue, exchange, routingKey);
  }

  return { queue, deadLetterQueue };
};
