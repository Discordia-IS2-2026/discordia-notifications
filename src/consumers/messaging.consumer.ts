import type { Logger } from 'pino';

import { parseMessagingEvent } from '../events/parse.js';
import type { MessagingEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { NotificationGate } from '../notification-settings/notification-gate.js';
import type { PushNotifier } from '../push/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import type { RetryPolicy } from './event-consumer.js';
import { createEventProcessor, projectMessagingEvent } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const MESSAGING_QUEUE = 'discordia-notifications.messaging';

// Solo dm.created de los DMs: dm.updated, dm.deleted y dm.reaction.* traen content.
// message.deleted: sus menciones salen del historial y de los contadores (H-11).
export const MESSAGING_ROUTING_KEYS = ['message.created', 'message.deleted', 'dm.created'] as const;

export interface MessagingConsumerOptions {
  db: TransactionalDb;
  /** Exchange de discordia-messaging (RABBITMQ_MESSAGING_EXCHANGE). */
  exchange: string;
  logger: Logger;
  /** Emisiones de Socket.IO después del commit; sin él, no emite. */
  realtime?: RealtimeNotifier;
  /** Push de menciones y DMs después del commit; sin él, no manda. */
  push?: PushNotifier;
  /**
   * Decide las notificaciones destacadas de los mensajes de canal (preferencias y
   * visibilidad, ADR 0005). Sin él se publican en el acto, como si todos vieran el canal.
   */
  gate?: NotificationGate;
  /** Solo para tests: una cola propia para no competir con el servicio corriendo. */
  queue?: string;
  retry?: RetryPolicy;
}

/**
 * Desde discordia-messaging: última actividad por canal y señalador del autor
 * (message.created), menciones de mensajes borrados (message.deleted) y DMs nuevos
 * (dm.created).
 */
export const messagingConsumer = ({
  db,
  exchange,
  logger,
  realtime,
  push,
  gate,
  queue = MESSAGING_QUEUE,
  retry,
}: MessagingConsumerOptions): ChannelSetup =>
  createEventConsumer<MessagingEvent>({
    queue,
    exchange,
    routingKeys: MESSAGING_ROUTING_KEYS,
    parse: parseMessagingEvent,
    process: createEventProcessor(db, projectMessagingEvent, realtime, push, gate),
    logger,
    retry,
  });
