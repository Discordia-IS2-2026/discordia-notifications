import type { PrismaClient } from '../generated/prisma/client.js';

/** Servidores cuyas rooms tiene que tener el socket de un usuario al conectar. */
export type ServerMembershipLookup = (userId: string) => Promise<string[]>;

/**
 * Membresías abiertas (left_at NULL) de servidores no borrados. A diferencia de
 * GET /read-states, incluye los suspendidos: el socket tiene que estar en
 * server:{id} para enterarse de server.reactivated.
 */
export const createServerMembershipLookup =
  (db: Pick<PrismaClient, '$queryRaw'>): ServerMembershipLookup =>
  async (userId) => {
    const rows = await db.$queryRaw<Array<{ serverId: string }>>`
      SELECT m.server_id::text AS "serverId"
      FROM server_memberships m
      WHERE m.user_id = ${userId}::uuid
        AND m.left_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = m.server_id)
    `;
    return rows.map((row) => row.serverId);
  };
