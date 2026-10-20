import type { Logger } from 'pino';

import { parseMessagingEvent } from '../events/parse.js';
import type { MessagingEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { PushNotifier } from '../push/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import type { RetryPolicy } from './event-consumer.js';
import { createEventProcessor, projectMessagingEvent } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const MESSAGING_QUEUE = 'discordia-notifications.messaging';

// Solo dm.created de los DMs: dm.updated, dm.deleted y dm.reaction.* traen content.
export const MESSAGING_ROUTING_KEYS = ['message.created', 'dm.created'] as const;

export interface MessagingConsumerOptions {
  db: TransactionalDb;
  /** Exchange de discordia-messaging (RABBITMQ_MESSAGING_EXCHANGE). */
  exchange: string;
  logger: Logger;
  /** Emisiones de Socket.IO después del commit; sin él, no emite. */
  realtime?: RealtimeNotifier;
  /** Push de menciones y DMs después del commit; sin él, no manda. */
  push?: PushNotifier;
  /** Solo para tests: una cola propia para no competir con el servicio corriendo. */
  queue?: string;
  retry?: RetryPolicy;
}

/**
 * Desde discordia-messaging: última actividad por canal y señalador del autor
 * (message.created), y DMs nuevos (dm.created).
 */
export const messagingConsumer = ({
  db,
  exchange,
  logger,
  realtime,
  push,
  queue = MESSAGING_QUEUE,
  retry,
}: MessagingConsumerOptions): ChannelSetup =>
  createEventConsumer<MessagingEvent>({
    queue,
    exchange,
    routingKeys: MESSAGING_ROUTING_KEYS,
    parse: parseMessagingEvent,
    process: createEventProcessor(db, projectMessagingEvent, realtime, push),
    logger,
    retry,
  });
