/** Room por usuario: todos los sockets de un usuario (pestañas, dispositivos) la comparten. */
export const userRoom = (userId: string): string => `user:${userId}`;
