import type { Logger } from 'pino';

export type RevocationCheck = (userId: string, issuedAt: number | undefined) => Promise<boolean>;

/** Lectura mínima que necesita el chequeo (un cliente de `redis` la cumple). */
export interface RevocationStore {
  get(key: string): Promise<string | null>;
}

/**
 * Mismo criterio que discordia-gateway y discordia-messaging: discordia-users
 * escribe password_revoked:{userId} = <epoch en segundos> al resetear la
 * contraseña, y todo access token emitido antes de esa marca deja de valer.
 * Si Redis no responde se deja pasar (fail-open) para no tirar el realtime.
 */
export const createRevocationCheck =
  (store: RevocationStore, logger: Logger): RevocationCheck =>
  async (userId, issuedAt) => {
    if (issuedAt === undefined) {
      return false;
    }

    try {
      const revokedAt = await store.get(`password_revoked:${userId}`);
      return revokedAt !== null && issuedAt < Number(revokedAt);
    } catch (error) {
      logger.warn({ err: error, userId }, 'revocation check failed, allowing the connection');
      return false;
    }
  };
