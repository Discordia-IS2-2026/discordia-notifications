import type { Server as HttpServer } from 'node:http';

import jwt from 'jsonwebtoken';
import type { Logger } from 'pino';
import { Server } from 'socket.io';
import type { ServerOptions, Socket } from 'socket.io';

import type { RevocationCheck } from './revocation.js';
import { userRoom } from './rooms.js';

/** Path propio para convivir con el Socket.IO de messaging detrás del mismo gateway. */
export const SOCKET_PATH = '/notifications/socket.io';

/**
 * Prefijo de los canales del redis-adapter. Messaging usa el default
 * ("socket.io") sobre el mismo Redis: con el mismo prefijo, sus broadcasts y
 * sus disconnectSockets() sobre user:{id} alcanzarían también a estos sockets.
 */
export const ADAPTER_KEY = 'discordia-notifications';

interface AccessTokenPayload {
  sub: string;
  rol: 'user' | 'staff';
  type: 'access' | 'refresh';
  iat?: number;
}

export interface SocketServerDependencies {
  jwtSecret: string;
  isTokenRevoked: RevocationCheck;
  logger: Logger;
  /** createAdapter(pub, sub, { key: ADAPTER_KEY }) en producción; en memoria si se omite. */
  adapter?: ServerOptions['adapter'];
}

// Igual que discordia-messaging: se exige el access_token real en
// handshake.auth.token, firmado con JWT_SECRET. Un JWT de tipo "refresh" se rechaza.
const verifyAccessToken = (
  socket: Socket,
  jwtSecret: string,
  logger: Logger,
): { userId: string; issuedAt?: number } | undefined => {
  const token: unknown = socket.handshake.auth?.token;
  if (typeof token !== 'string' || token.length === 0) {
    return undefined;
  }

  try {
    const payload = jwt.verify(token, jwtSecret) as AccessTokenPayload;
    return payload.type === 'access' && typeof payload.sub === 'string'
      ? { userId: payload.sub, issuedAt: payload.iat }
      : undefined;
  } catch (error) {
    logger.warn(
      { err: error, socketId: socket.id },
      'invalid or expired access token in handshake',
    );
    return undefined;
  }
};

/**
 * Adjunta Socket.IO al http.Server del servicio. Por ahora solo autentica y
 * une cada socket a la room user:{userId}; los eventos se agregan después.
 */
export const createSocketServer = (
  httpServer: HttpServer,
  { jwtSecret, isTokenRevoked, logger, adapter }: SocketServerDependencies,
): Server => {
  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    serveClient: false,
    ...(adapter ? { adapter } : {}),
  });

  // Autenticación: JWT válido y no revocado por un reset de contraseña.
  io.use((socket, next) => {
    const identity = verifyAccessToken(socket, jwtSecret, logger);
    if (!identity) {
      next(new Error('missing or invalid access token in handshake auth'));
      return;
    }

    isTokenRevoked(identity.userId, identity.issuedAt)
      .then((revoked) => {
        if (revoked) {
          next(new Error('access token has been revoked'));
          return;
        }
        socket.data.userId = identity.userId;
        next();
      })
      .catch((error: unknown) => {
        logger.error({ err: error, userId: identity.userId }, 'revocation check failed');
        next(new Error('revocation check failed'));
      });
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;

    void socket.join(userRoom(userId));
    logger.info({ socketId: socket.id, userId }, 'socket connected');

    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, reason }, 'socket disconnected');
    });
  });

  logger.info({ path: SOCKET_PATH }, 'Socket.IO server attached');

  return io;
};
