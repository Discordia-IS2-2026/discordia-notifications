import type { PrismaClient } from '../generated/prisma/client.js';
import type {
  DmCreatedEvent,
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessagingEvent,
  ServersEvent,
  UsersEvent,
  VoiceEvent,
} from '../events/schemas.js';
import {
  applyChannelDeleted,
  applyDmCreated,
  applyMembershipAdded,
  applyMembershipRevoked,
  applyMessageCreated,
  applyMessageDeleted,
  applyServerDeleted,
  applyServerReactivated,
  applyServerSuspended,
  applyServerUpdated,
  isLiveChannel,
} from '../projections/projections.js';
import type { Tx } from '../projections/projections.js';
import {
  applyOwnershipTransferCancelled,
  applyOwnershipTransferRejected,
  applyOwnershipTransferRequested,
  applyOwnershipTransferred,
  cancelOwnershipTransfersOfServer,
} from '../projections/ownership-transfers.js';
import type { OwnershipTransferApplied } from '../projections/ownership-transfers.js';
import { immediateNotificationGate } from '../notification-settings/notification-gate.js';
import type {
  NotificationCandidate,
  NotificationGate,
  PendingNotifications,
} from '../notification-settings/notification-gate.js';
import { loadChannelSettings } from '../notification-settings/notification-settings.repository.js';
import { resolveChannelNotificationLevel, shouldNotify } from '../notification-settings/resolve.js';
import { noopPushNotifier } from '../push/notifier.js';
import { countUnreadOwnershipTransfers } from '../read-states/ownership-transfers.js';
import type { PushEffect, PushNotifier } from '../push/notifier.js';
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
  /** Qué avisar por push una vez commiteada la transacción. */
  push?: PushEffect[];
  /**
   * Notificaciones destacadas de un message.created (menciones y nivel 'all'): las
   * decide el NotificationGate después del commit, con la visibilidad del canal.
   */
  notifications?: PendingNotifications;
}

export type Projection<E> = (tx: Tx, event: E) => Promise<ProjectionResult>;

export type TransactionalDb = Pick<PrismaClient, '$transaction'>;

/**
 * Registra el eventId y aplica el evento en UNA transacción: o quedan las dos
 * cosas o ninguna. Un reintento después de un fallo vuelve a empezar de cero, y
 * una reentrega después del commit se detecta como duplicada.
 *
 * Los efectos de tiempo real y de push se publican recién cuando $transaction
 * resolvió (después del commit) y solo si el evento se aplicó. Ningún notifier
 * tira y el push corre en segundo plano, así que un fallo al emitir o al mandar
 * no cambia el resultado ni el ack, y el push no demora el procesamiento.
 *
 * Las notificaciones destacadas de un mensaje pasan por el `gate` (ADR 0005), que
 * consulta la visibilidad del canal fuera de la transacción. Sin gate se publican
 * en el acto, como si todos vieran el canal (tests y usos sin servers).
 */
export const createEventProcessor =
  <E extends { eventId: string }>(
    db: TransactionalDb,
    project: Projection<E>,
    realtime: RealtimeNotifier = noopNotifier,
    pushNotifier: PushNotifier = noopPushNotifier,
    gate: NotificationGate = immediateNotificationGate(realtime, pushNotifier),
    /**
     * Trabajo previo a la transacción, que no puede hacerse adentro (una llamada a
     * servers no retiene el lock del servidor): hoy, filtrar las menciones por
     * visibilidad (filterVisibleMentions).
     */
    prepare: (event: E) => Promise<E> = async (event) => event,
  ): EventProcessor<E> =>
  async (received) => {
    const event = await prepare(received);
    const { outcome, effects, push, notifications } = await db.$transaction(async (tx) => {
      const claimed = await tx.$executeRaw`
        INSERT INTO processed_events (event_id) VALUES (${event.eventId}::uuid)
        ON CONFLICT (event_id) DO NOTHING
      `;
      if (claimed === 0) return { outcome: 'duplicate' as const, effects: [], push: [] };
      const result = await project(tx, event);
      return result.changed > 0
        ? {
            outcome: 'applied' as const,
            effects: result.effects,
            push: result.push ?? [],
            notifications: result.notifications,
          }
        : { outcome: 'ignored' as const, effects: [], push: [] };
    });
    // channel.activity pasa por el gate: solo a los que ven el canal (H-06).
    const direct: RealtimeEffect[] = [];
    for (const effect of effects) {
      if (effect.type === 'channel.activity') {
        const { serverId, channelId, lastMessageId, lastMessageAt, authorId } = effect;
        gate.publishActivity({ serverId, channelId, lastMessageId, lastMessageAt, authorId });
      } else direct.push(effect);
    }
    if (direct.length > 0) realtime.publish(direct);
    if (push.length > 0) pushNotifier.publish(push);
    if (notifications) gate.publish(notifications);
    return outcome;
  };

/**
 * Transferencia de propiedad (sin NotificationGate: ni silenciado ni niveles). Si
 * cambió algo: ownership_transfer.updated a los dos usuarios con sus avisos sin
 * leer; push al destinatario si es una solicitud nueva y al dueño si se guardó el
 * resultado (aceptada o rechazada). Una cancelación no manda push.
 */
const ownershipTransferResult = (
  ids: { transferId: string; serverId: string; fromOwnerId: string; toUserId: string },
  reason: string | null,
  applied: OwnershipTransferApplied,
): ProjectionResult => {
  if (applied.changed === 0) return { changed: 0, effects: [] };
  const { transferId, serverId, fromOwnerId, toUserId } = ids;
  const push: PushEffect[] = [];
  if (applied.requested) {
    push.push({
      type: 'ownership_transfer',
      kind: 'request',
      userId: toUserId,
      serverId,
      transferId,
    });
  }
  if (applied.result) {
    push.push({
      type: 'ownership_transfer',
      kind: applied.result,
      userId: fromOwnerId,
      serverId,
      transferId,
    });
  }
  return {
    changed: applied.changed,
    effects: [
      {
        type: 'ownership_transfer.updated',
        transferId,
        serverId,
        status: applied.status,
        reason: applied.status === 'CANCELLED' ? reason : null,
        notices: applied.unread,
      },
    ],
    push,
  };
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
    case 'server.deleted': {
      const { serverId, deletedAt } = event.payload;
      const changed = await applyServerDeleted(tx, event);
      const closed = membershipEffects(changed, { type: 'server.closed', serverId });
      // Con el lock del servidor ya tomado: sus solicitudes pendientes quedan
      // canceladas, sin aviso; el socket solo les actualiza la lista a los dos.
      const cancelled = await cancelOwnershipTransfersOfServer(tx, serverId, deletedAt);
      if (cancelled.length === 0) return closed;
      const effects: RealtimeEffect[] = [...closed.effects];
      for (const { transferId, userIds } of cancelled) {
        effects.push({
          type: 'ownership_transfer.updated',
          transferId,
          serverId,
          status: 'CANCELLED',
          reason: 'SERVER_DELETED',
          notices: await Promise.all(
            userIds.map(async (userId) => ({
              userId,
              unreadCount: await countUnreadOwnershipTransfers(tx, userId),
            })),
          ),
        });
      }
      return { changed: changed + cancelled.length, effects };
    }
    case 'channel.deleted':
      return { changed: await applyChannelDeleted(tx, event), effects: [] };
    // Los sockets siguen en server:{id}: así les llega la reactivación.
    case 'server.suspended':
      return membershipEffects(await applyServerSuspended(tx, event), {
        type: 'server.suspension',
        serverId: event.payload.serverId,
        suspended: true,
      });
    case 'server.reactivated':
      return membershipEffects(await applyServerReactivated(tx, event), {
        type: 'server.suspension',
        serverId: event.payload.serverId,
        suspended: false,
      });
    case 'server.updated': {
      const { serverId, name, iconUrl, bannerUrl, updatedAt } = event.payload;
      return membershipEffects(await applyServerUpdated(tx, event), {
        type: 'server.updated',
        serverId,
        name,
        iconUrl,
        bannerUrl,
        updatedAt,
      });
    }
    // No hay nada que proyectar: solo se reenvía el aviso. Cuenta como aplicado
    // por la fila de processed_events, así una reentrega no avisa dos veces.
    case 'report.created': {
      const { reviewerIds, serverId, reportId, targetType, createdAt } = event.payload;
      return {
        changed: 1,
        effects: [
          { type: 'report.created', reviewerIds, serverId, reportId, targetType, createdAt },
        ],
      };
    }
    // Aislamiento temporal: no hay nada que proyectar, solo se reenvía el aviso
    // (processed_events evita reemitir un eventId repetido). Los dos tipos dan el
    // mismo aviso: el cliente vuelve a pedir el estado y no se fía del evento.
    case 'member.timeout.updated':
    case 'member.timeout.expired': {
      const { serverId, userId } = event.payload;
      return { changed: 1, effects: [{ type: 'member.timeout.changed', serverId, userId }] };
    }
    case 'ownership.transfer.requested':
      return ownershipTransferResult(
        event.payload,
        null,
        await applyOwnershipTransferRequested(tx, event),
      );
    case 'ownership.transfer.rejected':
      return ownershipTransferResult(
        event.payload,
        null,
        await applyOwnershipTransferRejected(tx, event),
      );
    case 'ownership.transfer.cancelled':
      return ownershipTransferResult(
        event.payload,
        event.payload.reason,
        await applyOwnershipTransferCancelled(tx, event),
      );
    case 'ownership.transferred': {
      const { transferId, serverId, previousOwnerId, newOwnerId } = event.payload;
      return ownershipTransferResult(
        { transferId, serverId, fromOwnerId: previousOwnerId, toUserId: newOwnerId },
        null,
        await applyOwnershipTransferred(tx, event),
      );
    }
    case 'report.resolved': {
      const { reviewerIds, serverId, reportId, status, resolvedBy, resolvedAt } = event.payload;
      return {
        changed: 1,
        effects: [
          {
            type: 'report.resolved',
            reviewerIds,
            serverId,
            reportId,
            status,
            resolvedBy,
            resolvedAt,
          },
        ],
      };
    }
  }
};

/**
 * channel.activity solo si el evento avanzó el último mensaje del canal, con el
 * server_id que quedó en la fila (del evento o ya guardado). Sin server_id o
 * con el canal borrado no hay a quién avisar. Nunca lleva el contenido.
 *
 * Notificaciones destacadas (ADR 0005), que decide el gate después del commit:
 * - cada usuario al que se le insertó la fila en `mentions` (applyMessageCreated
 *   solo las inserta en un canal vivo) es candidato por mención, permitido según su
 *   nivel efectivo (canal, servidor o default 'mentions'; en un hilo sin
 *   preferencia propia, la de su canal padre);
 * - si el mensaje avanzó un canal vivo, cada miembro con nivel efectivo 'all' (que
 *   no sea el autor ni ya esté mencionado) es candidato por mensaje.
 * Las preferencias se leen en una sola consulta, dentro de la transacción.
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

  const live = advanced && isLiveChannel(advanced) ? advanced : null;
  const serverId = mentioned?.serverId ?? live?.serverId;
  if (!serverId) return { changed, effects };

  const settings = await loadChannelSettings(tx, serverId, event.channelId, event.parentChannelId);
  const levelOf = (userId: string) =>
    resolveChannelNotificationLevel(settings.get(userId.toLowerCase()) ?? {}).level;

  const candidates: NotificationCandidate[] = [];
  const mentionedIds = new Set<string>();
  for (const userId of mentioned?.userIds ?? []) {
    mentionedIds.add(userId.toLowerCase());
    candidates.push({ userId, mention: true, allowed: shouldNotify(levelOf(userId), true) });
  }
  if (live) {
    const author = event.authorId.toLowerCase();
    for (const userId of settings.keys()) {
      if (userId === author || mentionedIds.has(userId)) continue;
      if (levelOf(userId) === 'all') candidates.push({ userId, mention: false, allowed: true });
    }
  }

  if (candidates.length === 0) return { changed, effects };
  return {
    changed,
    effects,
    notifications: {
      serverId,
      channelId: event.channelId,
      messageId: event.messageId,
      authorId: event.authorId,
      createdAt: event.createdAt,
      candidates,
    },
  };
};

/**
 * dm.activity y un push al destinatario solo si se guardó su fila (DM nuevo
 * para él): un evento repetido o inconsistente no avisa. Como mention.received,
 * se emite aunque el DM llegue tarde; el cliente lo descarta si ya lo había
 * leído (y el push, si ya no le queda nada sin leer).
 *
 * dm_read_state.updated al remitente si su propio DM le avanzó el punto de
 * lectura, para que sus otras pestañas y dispositivos dejen de contar lo que
 * tenía sin leer en esa conversación. Solo ids, nunca contenido.
 */
export const projectDmCreated: Projection<DmCreatedEvent> = async (tx, event) => {
  const { changed, delivered, senderRead } = await applyDmCreated(tx, event);
  const effects: RealtimeEffect[] = [];
  const push: PushEffect[] = [];

  if (delivered) {
    effects.push({
      type: 'dm.activity',
      userId: event.recipientId,
      conversationId: event.conversationId,
      senderId: event.senderId,
      messageId: event.messageId,
      createdAt: event.createdAt,
    });
    push.push({
      type: 'dm',
      userId: event.recipientId,
      conversationId: event.conversationId,
      messageId: event.messageId,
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

  return { changed, effects, push };
};

/** La cola de messaging trae mensajes de canal y DMs: cada uno con su proyección. */
/**
 * message.deleted (H-11): las menciones del mensaje salen del historial y de los
 * contadores. A quien la tenía sin leer se le manda read_state.updated con el nuevo
 * mentionCount del canal (el historial se vuelve a pedir al abrirlo). Solo ids.
 */
export const projectMessageDeleted: Projection<MessageDeletedEvent> = async (tx, event) => {
  const { changed, unreadChanges } = await applyMessageDeleted(tx, event);
  return {
    changed,
    effects: unreadChanges.map(({ userId, lastReadAt, mentionCount }) => ({
      type: 'channel.read_state' as const,
      userId,
      channelId: event.channelId,
      lastReadAt,
      mentionCount,
    })),
  };
};

export const projectMessagingEvent: Projection<MessagingEvent> = (tx, event) => {
  if (event.type === 'dm.created') return projectDmCreated(tx, event);
  if (event.type === 'message.deleted') return projectMessageDeleted(tx, event);
  return projectMessageCreated(tx, event);
};

/**
 * call.incoming: un push al destinatario. No hay nada que proyectar (la llamada vive en
 * discordia-voice y el aviso en pantalla le llega por su propio socket): se cuenta como
 * aplicado por la fila de processed_events, así una reentrega no avisa dos veces. El
 * notifier descarta el push si la llamada ya dejó de sonar cuando le toca enviarlo.
 */
export const projectVoiceEvent: Projection<VoiceEvent> = async (_tx, event) => ({
  changed: 1,
  effects: [],
  push: [
    {
      type: 'call',
      userId: event.payload.calleeId,
      callId: event.payload.callId,
      conversationId: event.payload.conversationId,
      expiresAt: event.payload.expiresAt.toISOString(),
    },
  ],
});

/**
 * Eventos de amistad de discordia-users (US Amigos): un aviso friend.updated a
 * cada uno de los dos usuarios (a todas sus pestañas y dispositivos), cada uno
 * con el otro usuario desde su punto de vista. No hay nada que proyectar: cuenta
 * como aplicado por la fila de processed_events, así una reentrega no avisa dos
 * veces.
 */
export const projectUsersEvent: Projection<UsersEvent> = async (_tx, event) => {
  switch (event.type) {
    case 'friend.request.created': {
      const { requesterId, addresseeId, createdAt } = event.payload;
      return {
        changed: 1,
        effects: [
          {
            type: 'friend.updated',
            at: createdAt,
            notices: [
              { recipientId: addresseeId, kind: 'request_received', userId: requesterId },
              { recipientId: requesterId, kind: 'request_sent', userId: addresseeId },
            ],
          },
        ],
      };
    }
    case 'friend.request.accepted': {
      const { requesterId, addresseeId, acceptedAt } = event.payload;
      return {
        changed: 1,
        effects: [
          {
            type: 'friend.updated',
            at: acceptedAt,
            notices: [
              { recipientId: requesterId, kind: 'request_accepted', userId: addresseeId },
              { recipientId: addresseeId, kind: 'request_accepted', userId: requesterId },
            ],
          },
        ],
      };
    }
    case 'friend.removed': {
      const { userId, otherUserId, removedAt } = event.payload;
      return {
        changed: 1,
        effects: [
          {
            type: 'friend.updated',
            at: removedAt,
            notices: [
              { recipientId: otherUserId, kind: 'removed', userId },
              { recipientId: userId, kind: 'removed', userId: otherUserId },
            ],
          },
        ],
      };
    }
  }
};
