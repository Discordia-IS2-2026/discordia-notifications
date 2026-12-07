import type { Logger } from 'pino';
import type { Server } from 'socket.io';

import { PLATFORM_STATUS_ROOM, serverRoom, userRoom } from './rooms.js';

// Contrato de cada evento: docs/contracts/socket-events.md.

export const CHANNEL_ACTIVITY = 'channel.activity';
export const MENTION_RECEIVED = 'mention.received';
export const READ_STATE_UPDATED = 'read_state.updated';
export const MEMBERSHIP_REVOKED = 'membership.revoked';
export const MEMBER_REMOVED = 'member.removed';
export const MEMBER_ADDED = 'member.added';
export const SERVER_SUSPENDED = 'server.suspended';
export const SERVER_REACTIVATED = 'server.reactivated';
export const SERVER_UPDATED = 'server.updated';
export const DM_ACTIVITY = 'dm.activity';
export const DM_READ_STATE_UPDATED = 'dm_read_state.updated';
export const SERVER_DELETED = 'server.deleted';
export const CHANNEL_NOTIFICATION = 'channel.notification';
export const NOTIFICATION_SETTINGS_UPDATED = 'notification_settings.updated';
export const REPORT_CREATED = 'report.created';
export const REPORT_RESOLVED = 'report.resolved';
export const MEMBER_TIMEOUT_CHANGED = 'member.timeout.changed';
export const FRIEND_UPDATED = 'friend.updated';
export const OWNERSHIP_TRANSFER_UPDATED = 'ownership_transfer.updated';
export const OWNERSHIP_TRANSFER_READ_STATE = 'ownership_transfer.read_state';

/**
 * Qué le pasó a la amistad, visto por quien recibe el aviso (US Amigos):
 * - request_received: userId me mandó una solicitud;
 * - request_sent: le mandé una a userId (para mis otras pestañas y dispositivos);
 * - request_accepted: userId y yo pasamos a ser amigos (acepté yo o aceptó él);
 * - removed: ya no hay relación con userId (rechazo, cancelación o eliminación;
 *   no se dice cuál, para no avisarle a nadie "te rechazaron").
 */
export type FriendUpdateKind = 'request_received' | 'request_sent' | 'request_accepted' | 'removed';

/** Una preferencia de notificación tal como quedó (level null y muted false = sin configurar). */
export interface NotificationSettingChange {
  scopeType: 'server' | 'channel';
  scopeId: string;
  serverId: string;
  level: 'all' | 'mentions' | 'none' | null;
  muted: boolean;
}

export interface ChannelActivity {
  serverId: string;
  channelId: string;
  lastMessageId: string;
  lastMessageAt: Date;
  authorId: string;
}

/** Lo que cambió en el servidor por un evento ya commiteado, para reflejarlo en los sockets. */
export type RealtimeEffect =
  | { type: 'platform.status.updated' }
  /**
   * Sin `recipients`: a todo el servidor (sin visibilidad, tests). Con `recipients`: solo
   * a la room de cada uno de esos usuarios (los que ven el canal, H-06).
   */
  | ({ type: 'channel.activity'; recipients?: readonly string[] } & ChannelActivity)
  | { type: 'membership.joined'; userId: string; serverId: string }
  | { type: 'membership.left'; userId: string; serverId: string; reason: string; revokedAt: Date }
  | { type: 'server.closed'; serverId: string }
  | { type: 'server.suspension'; serverId: string; suspended: boolean }
  /** Nombre, ícono o banner editados: el estado vigente, para todos los miembros. */
  | {
      type: 'server.updated';
      serverId: string;
      name: string;
      iconUrl: string | null;
      bannerUrl: string | null;
      updatedAt: Date;
    }
  | {
      type: 'mention.received';
      userId: string;
      serverId: string;
      channelId: string;
      messageId: string;
      authorId: string;
      /** createdAt del mensaje (no el momento de la inserción). */
      createdAt: Date;
      /**
       * Si se muestra como notificación destacada (toast, banner). false: silenciado,
       * nivel 'none' o no puede ver el canal. Se emite igual: cuenta para el badge.
       */
      notify: boolean;
    }
  /**
   * Cambió lo que userId tiene sin leer en un canal sin que él lo leyera (por ahora,
   * se borró un mensaje que lo mencionaba): se emite como read_state.updated, con el
   * mismo payload que después de un ack, para que el cliente fije el mentionCount.
   */
  | {
      type: 'channel.read_state';
      userId: string;
      channelId: string;
      lastReadAt: Date;
      mentionCount: number;
    }
  /** Mensaje nuevo en un canal con nivel 'all' para userId (sin mención). Solo ids. */
  | {
      type: 'channel.notification';
      userId: string;
      serverId: string;
      channelId: string;
      messageId: string;
      authorId: string;
      createdAt: Date;
    }
  /** DM nuevo para el destinatario (userId). */
  | {
      type: 'dm.activity';
      userId: string;
      conversationId: string;
      senderId: string;
      messageId: string;
      createdAt: Date;
    }
  /** Reporte nuevo: a cada moderador (reviewerIds), conectado en cualquier pestaña. */
  | {
      type: 'report.created';
      reviewerIds: string[];
      serverId: string;
      reportId: string;
      targetType: 'MESSAGE' | 'USER';
      createdAt: Date;
    }
  /** Un moderador cerró un reporte: el resto lo saca de su lista de pendientes. */
  | {
      type: 'report.resolved';
      reviewerIds: string[];
      serverId: string;
      reportId: string;
      status: 'RESOLVED' | 'DISMISSED';
      resolvedBy: string;
      resolvedAt: Date;
    }
  /**
   * El aislamiento temporal de userId en serverId cambió (aislado, reemplazado,
   * levantado o vencido). Solo ids: el cliente vuelve a pedir el estado.
   */
  | { type: 'member.timeout.changed'; serverId: string; userId: string }
  /**
   * Cambio de amistad: un aviso por destinatario, cada uno con el otro usuario
   * (userId) desde su punto de vista. Solo ids: el cliente vuelve a pedir la lista.
   */
  | {
      type: 'friend.updated';
      notices: ReadonlyArray<{ recipientId: string; kind: FriendUpdateKind; userId: string }>;
      at: Date;
    }
  /**
   * Una transferencia de propiedad cambió (pedida, aceptada, rechazada o cancelada):
   * a cada uno de los dos usuarios (destinatario y dueño) con sus avisos de
   * transferencia sin leer. Solo ids: el cliente vuelve a pedir la lista a servers.
   */
  | {
      type: 'ownership_transfer.updated';
      transferId: string;
      serverId: string;
      status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED';
      /** Solo en CANCELLED: el motivo que mandó servers (null si no hay). */
      reason: string | null;
      notices: ReadonlyArray<{ userId: string; unreadCount: number }>;
    }
  /** userId marcó leídos sus avisos de transferencia: a sus otras pestañas y dispositivos. */
  | { type: 'ownership_transfer.read'; userId: string; unreadCount: number }
  /** El punto de lectura de userId en la conversación avanzó (su propio DM). */
  | {
      type: 'dm.read';
      userId: string;
      conversationId: string;
      lastReadAt: Date;
      unreadCount: number;
    };

/**
 * Emisiones y cambios de rooms. Ningún método tira: un fallo se loguea en warn
 * y no afecta el ack a RabbitMQ ni la respuesta HTTP. Se llama SIEMPRE después
 * del commit.
 */
export interface RealtimeNotifier {
  publish(effects: readonly RealtimeEffect[]): void;
  /** mentionCount: menciones del canal que siguen sin leer después del ack. */
  channelRead(userId: string, channelId: string, lastReadAt: Date, mentionCount: number): void;
  /**
   * Sin mentionCount: "todo leído" deja en 0 las menciones de todos los canales
   * y los DMs sin leer de todas las conversaciones.
   */
  allRead(userId: string, readAllAt: Date): void;
  /** unreadCount: DMs de la conversación que siguen sin leer después del ack. */
  directRead(userId: string, conversationId: string, lastReadAt: Date, unreadCount: number): void;
  /** Una preferencia de notificación cambió: a las otras pestañas y dispositivos del usuario. */
  settingsUpdated(userId: string, setting: NotificationSettingChange): void;
}

/** Lo único que se usa de Socket.IO: con el redis-adapter alcanza a todas las instancias. */
export type RealtimeServer = Pick<Server, 'to' | 'in'>;

export const createRealtimeNotifier = (io: RealtimeServer, logger: Logger): RealtimeNotifier => {
  // Solo tipo de evento e ids en los logs: nunca contenido.
  const attempt = (event: string, ids: Record<string, string>, action: () => void): void => {
    try {
      action();
      logger.debug({ event, ...ids }, 'realtime event sent');
    } catch (error) {
      logger.warn({ err: error, event, ...ids }, 'realtime event failed');
    }
  };

  // Después de un ack del canal y cuando un mensaje borrado le saca una mención.
  const emitChannelRead = (
    userId: string,
    channelId: string,
    lastReadAt: Date,
    mentionCount: number,
  ) =>
    attempt(READ_STATE_UPDATED, { userId, channelId }, () => {
      io.to(userRoom(userId)).emit(READ_STATE_UPDATED, {
        channelId,
        lastReadAt: lastReadAt.toISOString(),
        mentionCount,
      });
    });

  const emitDirectRead = (
    userId: string,
    conversationId: string,
    lastReadAt: Date,
    unreadCount: number,
  ): void =>
    attempt(DM_READ_STATE_UPDATED, { userId, conversationId }, () => {
      io.to(userRoom(userId)).emit(DM_READ_STATE_UPDATED, {
        conversationId,
        lastReadAt: lastReadAt.toISOString(),
        unreadCount,
      });
    });

  const apply = (effect: RealtimeEffect): void => {
    switch (effect.type) {
      case 'platform.status.updated': {
        attempt(effect.type, {}, () => {
          io.to(PLATFORM_STATUS_ROOM).emit(effect.type, {});
        });
        return;
      }
      case 'channel.activity': {
        const { serverId, channelId, lastMessageId, lastMessageAt, authorId, recipients } = effect;
        const payload = {
          serverId,
          channelId,
          lastMessageId,
          lastMessageAt: lastMessageAt.toISOString(),
          authorId,
        };
        if (!recipients) {
          attempt(effect.type, { serverId, channelId }, () => {
            io.to(serverRoom(serverId)).emit(CHANNEL_ACTIVITY, payload);
          });
          return;
        }
        for (const userId of recipients) {
          attempt(effect.type, { serverId, channelId, userId }, () => {
            io.to(userRoom(userId)).emit(CHANNEL_ACTIVITY, payload);
          });
        }
        return;
      }
      case 'membership.joined': {
        const { userId, serverId } = effect;

        // Antes del socketsJoin: le llega a los miembros que ya estaban, no al nuevo.
        attempt(MEMBER_ADDED, { userId, serverId }, () => {
          io.to(serverRoom(serverId)).emit(MEMBER_ADDED, { serverId, userId });
        });

        attempt(effect.type, { userId, serverId }, () => {
          io.in(userRoom(userId)).socketsJoin(serverRoom(serverId));
        });
        return;
      }
      case 'membership.left': {
        const { userId, serverId, reason, revokedAt } = effect;

        attempt(MEMBER_REMOVED, { userId, serverId }, () => {
          io.to(serverRoom(serverId)).emit(MEMBER_REMOVED, { serverId, userId, reason });
        });

        attempt(MEMBERSHIP_REVOKED, { userId, serverId }, () => {
          io.to(userRoom(userId)).emit(MEMBERSHIP_REVOKED, {
            serverId,
            reason,
            revokedAt: revokedAt.toISOString(),
          });
        });

        attempt(effect.type, { userId, serverId }, () => {
          io.in(userRoom(userId)).socketsLeave(serverRoom(serverId));
        });
        return;
      }
      case 'server.closed': {
        const room = serverRoom(effect.serverId);
        // Primero el aviso (los clientes lo sacan de la lista y de la pantalla) y
        // después se vacía la room: si se vaciara antes, nadie lo recibiría.
        attempt(SERVER_DELETED, { serverId: effect.serverId }, () => {
          io.to(room).emit(SERVER_DELETED, { serverId: effect.serverId });
        });
        attempt(effect.type, { serverId: effect.serverId }, () => {
          io.in(room).socketsLeave(room);
        });
        return;
      }
      case 'server.suspension': {
        const { serverId } = effect;
        const event = effect.suspended ? SERVER_SUSPENDED : SERVER_REACTIVATED;
        attempt(event, { serverId }, () => {
          io.to(serverRoom(serverId)).emit(event, { serverId });
        });
        return;
      }
      case 'server.updated': {
        const { serverId, name, iconUrl, bannerUrl, updatedAt } = effect;
        attempt(SERVER_UPDATED, { serverId }, () => {
          io.to(serverRoom(serverId)).emit(SERVER_UPDATED, {
            serverId,
            name,
            iconUrl,
            bannerUrl,
            updatedAt: updatedAt.toISOString(),
          });
        });
        return;
      }
      case 'mention.received': {
        const { userId, serverId, channelId, messageId, authorId, createdAt, notify } = effect;
        attempt(effect.type, { userId, serverId, channelId }, () => {
          io.to(userRoom(userId)).emit(MENTION_RECEIVED, {
            serverId,
            channelId,
            messageId,
            authorId,
            createdAt: createdAt.toISOString(),
            notify,
          });
        });
        return;
      }
      case 'channel.notification': {
        const { userId, serverId, channelId, messageId, authorId, createdAt } = effect;
        attempt(CHANNEL_NOTIFICATION, { userId, serverId, channelId }, () => {
          io.to(userRoom(userId)).emit(CHANNEL_NOTIFICATION, {
            serverId,
            channelId,
            messageId,
            authorId,
            createdAt: createdAt.toISOString(),
          });
        });
        return;
      }
      case 'dm.activity': {
        const { userId, conversationId, senderId, messageId, createdAt } = effect;
        attempt(DM_ACTIVITY, { userId, conversationId }, () => {
          io.to(userRoom(userId)).emit(DM_ACTIVITY, {
            conversationId,
            senderId,
            messageId,
            createdAt: createdAt.toISOString(),
          });
        });
        return;
      }
      case 'report.created': {
        const { reviewerIds, serverId, reportId, targetType, createdAt } = effect;
        for (const userId of reviewerIds) {
          attempt(REPORT_CREATED, { userId, serverId, reportId }, () => {
            io.to(userRoom(userId)).emit(REPORT_CREATED, {
              serverId,
              reportId,
              targetType,
              createdAt: createdAt.toISOString(),
            });
          });
        }
        return;
      }
      case 'report.resolved': {
        const { reviewerIds, serverId, reportId, status, resolvedBy, resolvedAt } = effect;
        for (const userId of reviewerIds) {
          attempt(REPORT_RESOLVED, { userId, serverId, reportId }, () => {
            io.to(userRoom(userId)).emit(REPORT_RESOLVED, {
              serverId,
              reportId,
              status,
              resolvedBy,
              resolvedAt: resolvedAt.toISOString(),
            });
          });
        }
        return;
      }
      case 'member.timeout.changed': {
        const { serverId, userId } = effect;
        // Una sola emisión a las dos rooms: Socket.IO entrega una vez por socket
        // aunque esté en ambas. server:{id} llega a los moderadores (y al resto de
        // los miembros) para actualizar la lista; user:{id} cubre al afectado aunque
        // su socket no esté en la room del servidor (ventana del handshake, o ya no
        // es miembro: el aislamiento sobrevive a irse del servidor).
        attempt(MEMBER_TIMEOUT_CHANGED, { serverId, userId }, () => {
          io.to([serverRoom(serverId), userRoom(userId)]).emit(MEMBER_TIMEOUT_CHANGED, {
            serverId,
            userId,
          });
        });
        return;
      }
      case 'friend.updated': {
        const at = effect.at.toISOString();
        for (const { recipientId, kind, userId } of effect.notices) {
          attempt(FRIEND_UPDATED, { userId: recipientId, otherUserId: userId }, () => {
            io.to(userRoom(recipientId)).emit(FRIEND_UPDATED, { kind, userId, at });
          });
        }
        return;
      }
      case 'ownership_transfer.updated': {
        const { transferId, serverId, status, reason } = effect;
        for (const { userId, unreadCount } of effect.notices) {
          attempt(OWNERSHIP_TRANSFER_UPDATED, { userId, transferId }, () => {
            io.to(userRoom(userId)).emit(OWNERSHIP_TRANSFER_UPDATED, {
              transferId,
              serverId,
              status,
              reason,
              unreadCount,
            });
          });
        }
        return;
      }
      case 'ownership_transfer.read':
        attempt(OWNERSHIP_TRANSFER_READ_STATE, { userId: effect.userId }, () => {
          io.to(userRoom(effect.userId)).emit(OWNERSHIP_TRANSFER_READ_STATE, {
            unreadCount: effect.unreadCount,
          });
        });
        return;
      case 'dm.read':
        emitDirectRead(effect.userId, effect.conversationId, effect.lastReadAt, effect.unreadCount);
        return;
      case 'channel.read_state':
        emitChannelRead(effect.userId, effect.channelId, effect.lastReadAt, effect.mentionCount);
        return;
    }
  };

  return {
    publish: (effects) => effects.forEach(apply),
    channelRead: emitChannelRead,
    allRead: (userId, readAllAt) =>
      attempt(READ_STATE_UPDATED, { userId }, () => {
        io.to(userRoom(userId)).emit(READ_STATE_UPDATED, { readAllAt: readAllAt.toISOString() });
      }),
    directRead: emitDirectRead,
    settingsUpdated: (userId, setting) =>
      attempt(NOTIFICATION_SETTINGS_UPDATED, { userId, scopeId: setting.scopeId }, () => {
        io.to(userRoom(userId)).emit(NOTIFICATION_SETTINGS_UPDATED, setting);
      }),
  };
};

/** Para tests y para usos sin Socket.IO: no emite nada. */
export const noopNotifier: RealtimeNotifier = {
  publish: () => undefined,
  channelRead: () => undefined,
  allRead: () => undefined,
  directRead: () => undefined,
  settingsUpdated: () => undefined,
};
