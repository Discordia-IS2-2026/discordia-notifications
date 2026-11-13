import jwt from 'jsonwebtoken';
import type { Logger } from 'pino';
import { Server } from 'socket.io';
import type { ServerOptions, Socket } from 'socket.io';

import type { ServerMembershipLookup } from './memberships.js';
import type { RevocationCheck } from './revocation.js';
import { PLATFORM_STATUS_ROOM, serverRoom, userRoom } from './rooms.js';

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
  /** Servidores del usuario, para unir el socket a server:{serverId} al conectar. */
  listServerIds: ServerMembershipLookup;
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

/** Mensaje genérico al cliente: el detalle queda en el log. El cliente reintenta. */
export const ROOMS_UNAVAILABLE = 'could not load server memberships, please retry';

/**
 * Crea el Socket.IO del servicio sin adjuntarlo: el caller hace
 * io.attach(httpServer). Así el notifier (que necesita `io`) puede pasarse a
 * createApp y a los consumidores antes de que exista el http.Server.
 *
 * Cada socket autenticado entra a user:{userId} y a server:{serverId} por cada
 * membresía activa. Contrato de eventos: docs/contracts/socket-events.md.
 */
export const createSocketServer = ({
  jwtSecret,
  isTokenRevoked,
  listServerIds,
  logger,
  adapter,
}: SocketServerDependencies): Server => {
  const io = new Server({
    path: SOCKET_PATH,
    serveClient: false,
    ...(adapter ? { adapter } : {}),
  });

  // Error con mensaje apto para el cliente: el detalle interno solo va al log.
  const reject = (message: string): Error => new Error(message);

  /**
   * Autentica (JWT válido y no revocado por un reset de contraseña) y une el
   * socket a user:{id} y a server:{id} por cada membresía activa. Si la
   * consulta falla, se rechaza la conexión y Socket.IO saca al socket de las
   * rooms; el cliente reintenta.
   *
   * Ventana conocida: un membership.* aplicado entre la consulta y el fin del
   * handshake no alcanza a este socket (io.in(...).socketsJoin solo ve sockets
   * ya conectados). Se corrige en la próxima reconexión.
   */
  const authorize = async (socket: Socket): Promise<void> => {
    const identity = verifyAccessToken(socket, jwtSecret, logger);
    if (!identity) throw reject('missing or invalid access token in handshake auth');
    const { userId, issuedAt } = identity;

    let revoked: boolean;
    try {
      revoked = await isTokenRevoked(userId, issuedAt);
    } catch (error) {
      logger.error({ err: error, userId }, 'revocation check failed');
      throw reject('revocation check failed');
    }
    if (revoked) throw reject('access token has been revoked');

    let serverIds: string[];
    try {
      serverIds = await listServerIds(userId);
    } catch (error) {
      logger.error({ err: error, userId }, 'could not load server memberships');
      throw reject(ROOMS_UNAVAILABLE);
    }

    socket.data.userId = userId;
    socket.data.serverCount = serverIds.length;
    socket.join([userRoom(userId), ...serverIds.map(serverRoom), PLATFORM_STATUS_ROOM]);
  };

  io.use((socket, next) => {
    authorize(socket).then(
      () => next(),
      (error: Error) => next(error),
    );
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    logger.info(
      { socketId: socket.id, userId, servers: socket.data.serverCount as number },
      'socket connected',
    );

    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, reason }, 'socket disconnected');
    });
  });

  logger.info({ path: SOCKET_PATH }, 'Socket.IO server created');

  return io;
};
