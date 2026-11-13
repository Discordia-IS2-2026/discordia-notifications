/** Room por usuario: todos los sockets de un usuario (pestañas, dispositivos) la comparten. */
export const userRoom = (userId: string): string => `user:${userId}`;

/** Room por servidor: los sockets de sus miembros activos. */
export const serverRoom = (serverId: string): string => `server:${serverId}`;
export const PLATFORM_STATUS_ROOM = 'platform:status';
