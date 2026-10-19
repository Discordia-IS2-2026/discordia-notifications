import type { PrismaClient } from '../generated/prisma/client.js';
import type {
  DmCreatedEvent,
  MessageCreatedEvent,
  MessagingEvent,
  ServersEvent,
} from '../events/schemas.js';
import {
  applyChannelDeleted,
  applyDmCreated,
  applyMembershipAdded,
  applyMembershipRevoked,
  applyMessageCreated,
  applyServerDeleted,
  isLiveChannel,
} from '../projections/projections.js';
import type { Tx } from '../projections/projections.js';
import { noopNotifier } from '../realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../realtime/notifier.js';

/**
 * - applied: el evento cambió al menos una fila.
 * - ignored: se registró como procesado pero no cambió nada (llegó tarde o ya estaba aplicado).
 * - duplicate: su eventId ya estaba en processed_events; no se tocó nada.
 */
export type ProcessOutcome = 'applied' | 'ignored' | 'duplicate';

export type EventProcessor<E> = (event: E) => Promise<ProcessOutcome>;

export interface ProjectionResult {
  /** Filas cambiadas: 0 = evento tardío o sin nada que cambiar. */
  changed: number;
  /** Qué reflejar en los sockets una vez commiteada la transacción. */
  effects: RealtimeEffect[];
}

export type Projection<E> = (tx: Tx, event: E) => Promise<ProjectionResult>;

export type TransactionalDb = Pick<PrismaClient, '$transaction'>;

/**
 * Registra el eventId y aplica el evento en UNA transacción: o quedan las dos
 * cosas o ninguna. Un reintento después de un fallo vuelve a empezar de cero, y
 * una reentrega después del commit se detecta como duplicada.
 *
 * Los efectos de tiempo real se publican recién cuando $transaction resolvió
 * (después del commit) y solo si el evento se aplicó. El notifier no tira, así
 * que un fallo al emitir no cambia el resultado ni el ack.
 */
export const createEventProcessor =
  <E extends { eventId: string }>(
    db: TransactionalDb,
    project: Projection<E>,
    realtime: RealtimeNotifier = noopNotifier,
  ): EventProcessor<E> =>
  async (event) => {
    const { outcome, effects } = await db.$transaction(async (tx) => {
      const claimed = await tx.$executeRaw`
        INSERT INTO processed_events (event_id) VALUES (${event.eventId}::uuid)
        ON CONFLICT (event_id) DO NOTHING
      `;
      if (claimed === 0) return { outcome: 'duplicate' as const, effects: [] };
      const result = await project(tx, event);
      return result.changed > 0
        ? { outcome: 'applied' as const, effects: result.effects }
        : { outcome: 'ignored' as const, effects: [] };
    });
    if (effects.length > 0) realtime.publish(effects);
    return outcome;
  };

/** Solo los eventos aplicados mueven rooms: uno tardío (0 filas) no toca los sockets. */
const membershipEffects = (changed: number, effect: RealtimeEffect): ProjectionResult => ({
  changed,
  effects: changed > 0 ? [effect] : [],
});

export const projectServersEvent: Projection<ServersEvent> = async (tx, event) => {
  switch (event.type) {
    case 'membership.added': {
      const { userId, serverId } = event.payload;
      return membershipEffects(await applyMembershipAdded(tx, event), {
        type: 'membership.joined',
        userId,
        serverId,
      });
    }
    case 'membership.revoked': {
      const { userId, serverId, reason, revokedAt } = event.payload;
      return membershipEffects(await applyMembershipRevoked(tx, event), {
        type: 'membership.left',
        userId,
        serverId,
        reason: reason ?? 'LEFT',
        revokedAt,
      });
    }
    case 'server.deleted':
      return membershipEffects(await applyServerDeleted(tx, event), {
        type: 'server.closed',
        serverId: event.payload.serverId,
      });
    case 'channel.deleted':
      return { changed: await applyChannelDeleted(tx, event), effects: [] };
  }
};

/**
 * channel.activity solo si el evento avanzó el último mensaje del canal, con el
 * server_id que quedó en la fila (del evento o ya guardado). Sin server_id o
 * con el canal borrado no hay a quién avisar. Nunca lleva el contenido.
 *
 * mention.received, uno por usuario al que se le insertó la fila en `mentions`.
 * applyMessageCreated solo las inserta en un canal vivo, con la misma condición
 * (`isLiveChannel`) que channel.activity.
 */
export const projectMessageCreated: Projection<MessageCreatedEvent> = async (tx, event) => {
  const { changed, advanced, mentioned } = await applyMessageCreated(tx, event);
  const effects: RealtimeEffect[] = [];

  if (advanced && isLiveChannel(advanced)) {
    effects.push({
      type: 'channel.activity',
      serverId: advanced.serverId,
      channelId: event.channelId,
      lastMessageId: advanced.lastMessageId,
      lastMessageAt: advanced.lastMessageAt,
      authorId: event.authorId,
    });
  }

  if (mentioned) {
    for (const userId of mentioned.userIds) {
      effects.push({
        type: 'mention.received',
        userId,
        serverId: mentioned.serverId,
        channelId: event.channelId,
        messageId: event.messageId,
        authorId: event.authorId,
        createdAt: event.createdAt,
      });
    }
  }

  return { changed, effects };
};

/**
 * dm.activity al destinatario solo si se guardó su fila (DM nuevo para él):
 * un evento repetido o inconsistente no avisa. Como mention.received, se emite
 * aunque el DM llegue tarde; el cliente lo descarta si ya lo había leído.
 *
 * dm_read_state.updated al remitente si su propio DM le avanzó el punto de
 * lectura, para que sus otras pestañas y dispositivos dejen de contar lo que
 * tenía sin leer en esa conversación. Solo ids, nunca contenido.
 */
export const projectDmCreated: Projection<DmCreatedEvent> = async (tx, event) => {
  const { changed, delivered, senderRead } = await applyDmCreated(tx, event);
  const effects: RealtimeEffect[] = [];

  if (delivered) {
    effects.push({
      type: 'dm.activity',
      userId: event.recipientId,
      conversationId: event.conversationId,
      senderId: event.senderId,
      messageId: event.messageId,
      createdAt: event.createdAt,
    });
  }

  if (senderRead) {
    effects.push({
      type: 'dm.read',
      userId: event.senderId,
      conversationId: event.conversationId,
      lastReadAt: senderRead.lastReadAt,
      unreadCount: senderRead.unreadCount,
    });
  }

  return { changed, effects };
};

/** La cola de messaging trae mensajes de canal y DMs: cada uno con su proyección. */
export const projectMessagingEvent: Projection<MessagingEvent> = (tx, event) =>
  event.type === 'dm.created' ? projectDmCreated(tx, event) : projectMessageCreated(tx, event);
