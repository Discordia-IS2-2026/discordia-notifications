import type { Logger } from 'pino';

import { parseUsersEvent } from '../events/parse.js';
import type { UsersEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import type { RetryPolicy } from './event-consumer.js';
import { createEventProcessor, projectUsersEvent } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const USERS_QUEUE = 'discordia-notifications.users';

// Los tres eventos de amistad que publica discordia-users (US Amigos).
export const USERS_ROUTING_KEYS = [
  'friend.request.created',
  'friend.request.accepted',
  'friend.removed',
] as const;

export interface UsersConsumerOptions {
  db: TransactionalDb;
  /** Exchange de discordia-users (RABBITMQ_USERS_EXCHANGE). */
  exchange: string;
  logger: Logger;
  /** Emisiones de Socket.IO después del commit; sin él, no emite. */
  realtime?: RealtimeNotifier;
  /** Solo para tests: una cola propia para no competir con el servicio corriendo. */
  queue?: string;
  retry?: RetryPolicy;
}

/**
 * Desde discordia-users: solicitudes de amistad y cambios de la relación. Se los
 * avisa por socket a los dos usuarios (friend.updated); el cliente vuelve a pedir
 * la lista a users. Mismo esquema que el resto: cola durable con DLQ y
 * processed_events para descartar duplicados (users publica al menos una vez).
 */
export const usersConsumer = ({
  db,
  exchange,
  logger,
  realtime,
  queue = USERS_QUEUE,
  retry,
}: UsersConsumerOptions): ChannelSetup =>
  createEventConsumer<UsersEvent>({
    queue,
    exchange,
    routingKeys: USERS_ROUTING_KEYS,
    parse: parseUsersEvent,
    process: createEventProcessor(db, projectUsersEvent, realtime),
    logger,
    retry,
  });
