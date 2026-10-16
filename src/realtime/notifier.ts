import type { Logger } from 'pino';
import type { Server } from 'socket.io';

import { serverRoom, userRoom } from './rooms.js';

// Contrato de cada evento: docs/contracts/socket-events.md.

export const CHANNEL_ACTIVITY = 'channel.activity';
export const MENTION_RECEIVED = 'mention.received';
export const READ_STATE_UPDATED = 'read_state.updated';

export interface ChannelActivity {
  serverId: string;
  channelId: string;
  lastMessageId: string;
  lastMessageAt: Date;
  authorId: string;
}

/** Lo que cambió en el servidor por un evento ya commiteado, para reflejarlo en los sockets. */
export type RealtimeEffect =
  | ({ type: 'channel.activity' } & ChannelActivity)
  | { type: 'membership.joined'; userId: string; serverId: string }
  | { type: 'membership.left'; userId: string; serverId: string }
  | { type: 'server.closed'; serverId: string }
  | {
      type: 'mention.received';
      userId: string;
      serverId: string;
      channelId: string;
      messageId: string;
      authorId: string;
    };

/**
 * Emisiones y cambios de rooms. Ningún método tira: un fallo se loguea en warn
 * y no afecta el ack a RabbitMQ ni la respuesta HTTP. Se llama SIEMPRE después
 * del commit.
 */
export interface RealtimeNotifier {
  publish(effects: readonly RealtimeEffect[]): void;
  channelRead(userId: string, channelId: string, lastReadAt: Date): void;
  allRead(userId: string, readAllAt: Date): void;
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

  const apply = (effect: RealtimeEffect): void => {
    switch (effect.type) {
      case 'channel.activity': {
        const { serverId, channelId, lastMessageId, lastMessageAt, authorId } = effect;
        attempt(effect.type, { serverId, channelId }, () => {
          io.to(serverRoom(serverId)).emit(CHANNEL_ACTIVITY, {
            serverId,
            channelId,
            lastMessageId,
            lastMessageAt: lastMessageAt.toISOString(),
            authorId,
          });
        });
        return;
      }
      case 'membership.joined':
        attempt(effect.type, { userId: effect.userId, serverId: effect.serverId }, () => {
          io.in(userRoom(effect.userId)).socketsJoin(serverRoom(effect.serverId));
        });
        return;
      case 'membership.left':
        attempt(effect.type, { userId: effect.userId, serverId: effect.serverId }, () => {
          io.in(userRoom(effect.userId)).socketsLeave(serverRoom(effect.serverId));
        });
        return;
      case 'server.closed': {
        const room = serverRoom(effect.serverId);
        attempt(effect.type, { serverId: effect.serverId }, () => {
          io.in(room).socketsLeave(room);
        });
        return;
      }
      case 'mention.received': {
        const { userId, serverId, channelId, messageId, authorId } = effect;
        attempt(effect.type, { userId, serverId, channelId }, () => {
          io.to(userRoom(userId)).emit(MENTION_RECEIVED, {
            serverId,
            channelId,
            messageId,
            authorId,
          });
        });
        return;
      }
    }
  };

  return {
    publish: (effects) => effects.forEach(apply),
    channelRead: (userId, channelId, lastReadAt) =>
      attempt(READ_STATE_UPDATED, { userId, channelId }, () => {
        io.to(userRoom(userId)).emit(READ_STATE_UPDATED, {
          channelId,
          lastReadAt: lastReadAt.toISOString(),
        });
      }),
    allRead: (userId, readAllAt) =>
      attempt(READ_STATE_UPDATED, { userId }, () => {
        io.to(userRoom(userId)).emit(READ_STATE_UPDATED, { readAllAt: readAllAt.toISOString() });
      }),
  };
};

/** Para tests y para usos sin Socket.IO: no emite nada. */
export const noopNotifier: RealtimeNotifier = {
  publish: () => undefined,
  channelRead: () => undefined,
  allRead: () => undefined,
};
