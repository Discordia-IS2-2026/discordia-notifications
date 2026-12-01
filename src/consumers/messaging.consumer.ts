import type { Logger } from 'pino';

import { parseMessagingEvent } from '../events/parse.js';
import type { MessagingEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { NotificationGate } from '../notification-settings/notification-gate.js';
import type { PushNotifier } from '../push/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import type { ChannelVisibility } from '../visibility/channel-visibility.js';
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
  /**
   * Quién ve cada canal (servers): a quien no lo ve no se le guarda la mención (H-06).
   * Sin él, se guardan todas, como antes.
   */
  visibility?: ChannelVisibility;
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
  visibility,
  queue = MESSAGING_QUEUE,
  retry,
}: MessagingConsumerOptions): ChannelSetup =>
  createEventConsumer<MessagingEvent>({
    queue,
    exchange,
    routingKeys: MESSAGING_ROUTING_KEYS,
    parse: parseMessagingEvent,
    process: createEventProcessor(
      db,
      projectMessagingEvent,
      realtime,
      push,
      gate,
      visibility ? filterVisibleMentions(visibility) : undefined,
    ),
    logger,
    retry,
  });

/**
 * H-06: de un message.created, quita de `mentions` a quien no puede ver el canal, así
 * no se le guarda la mención (ni historial ni contador) y no se le avisa. Cubre
 * @everyone y las menciones de rol, que messaging ya manda expandidas por usuario. Se
 * corre antes de la transacción. Si servers no responde, se guardan como siempre: GET
 * /read-states ya filtra los canales que no ve, y el gate no avisa sin saber.
 */
export const filterVisibleMentions =
  (visibility: ChannelVisibility) =>
  async (event: MessagingEvent): Promise<MessagingEvent> => {
    if (event.type !== 'message.created') return event;
    const author = event.authorId.toLowerCase();
    const recipients = [...new Set(event.mentions.map((id) => id.toLowerCase()))].filter(
      (id) => id !== author,
    );
    if (recipients.length === 0) return event;
    const visible = await visibility.visibleUsers(event.channelId, recipients);
    if (!visible) return event;
    const mentions = event.mentions.filter((id) => visible.has(id.toLowerCase()));
    return mentions.length === event.mentions.length ? event : { ...event, mentions };
  };
