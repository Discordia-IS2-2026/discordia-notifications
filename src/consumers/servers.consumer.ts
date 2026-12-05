import type { Logger } from 'pino';

import { parseServersEvent } from '../events/parse.js';
import type { ServersEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { PushNotifier } from '../push/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import type { RetryPolicy } from './event-consumer.js';
import { createEventProcessor, projectServersEvent } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const SERVERS_QUEUE = 'discordia-notifications.servers';

export const SERVERS_ROUTING_KEYS = [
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
] as const;

export interface ServersConsumerOptions {
  db: TransactionalDb;
  /** Exchange de discordia-servers (RABBITMQ_SERVERS_EXCHANGE). */
  exchange: string;
  logger: Logger;
  /** Emisiones de Socket.IO después del commit; sin él, no emite. */
  realtime?: RealtimeNotifier;
  /** Push después del commit (transferencias de propiedad); sin él, no manda. */
  push?: PushNotifier;
  /** Solo para tests: una cola propia para no competir con el servicio corriendo. */
  queue?: string;
  retry?: RetryPolicy;
}

/**
 * Membresías, servidores (estado y configuración), canales borrados, reportes,
 * aislamientos y transferencias de propiedad, desde discordia-servers.
 */
export const serversConsumer = ({
  db,
  exchange,
  logger,
  realtime,
  push,
  queue = SERVERS_QUEUE,
  retry,
}: ServersConsumerOptions): ChannelSetup =>
  createEventConsumer<ServersEvent>({
    queue,
    exchange,
    routingKeys: SERVERS_ROUTING_KEYS,
    parse: parseServersEvent,
    process: createEventProcessor(db, projectServersEvent, realtime, push),
    logger,
    retry,
  });
