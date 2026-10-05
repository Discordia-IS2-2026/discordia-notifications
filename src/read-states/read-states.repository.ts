import type { PrismaClient } from '../generated/prisma/client.js';

export type ReadStatesDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

export interface UnreadChannelRow {
  serverId: string;
  channelId: string;
  lastMessageId: string;
  lastMessageAt: Date;
}

export interface ReadStatesRepository {
  /** Canales sin leer del usuario, ordenados por servidor y actividad (más reciente primero). */
  listUnread(userId: string): Promise<UnreadChannelRow[]>;
  /** Avanza el señalador del canal a min(readAt, now()); nunca retrocede. */
  ack(userId: string, channelId: string, readAt: Date): Promise<void>;
  /** Marca todo como leído hasta now(); nunca retrocede. */
  ackAll(userId: string): Promise<void>;
}

/**
 * SQL directo (como src/projections/projections.ts): Prisma no expresa el
 * GREATEST con -infinity ni el upsert con GREATEST/LEAST. Parámetros con cast
 * explícito porque el driver los envía como texto.
 */
export const createReadStatesRepository = (db: ReadStatesDb): ReadStatesRepository => ({
  /**
   * Sin leer: last_message_at > GREATEST(last_read_at, read_all_at, joined_at),
   * con cada NULL como -infinity (nunca leyó / nunca marcó todo). Solo
   * membresías abiertas de servidores no borrados, y canales vivos con
   * server_id y actividad conocidos (el JOIN por server_id descarta los NULL).
   */
  listUnread: (userId) =>
    db.$queryRaw<UnreadChannelRow[]>`
      SELECT
        c.server_id::text AS "serverId",
        c.channel_id::text AS "channelId",
        c.last_message_id::text AS "lastMessageId",
        c.last_message_at AS "lastMessageAt"
      FROM server_memberships m
      JOIN channels c ON c.server_id = m.server_id
      LEFT JOIN read_states r ON r.user_id = m.user_id AND r.channel_id = c.channel_id
      LEFT JOIN user_settings s ON s.user_id = m.user_id
      WHERE m.user_id = ${userId}::uuid
        AND m.left_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = m.server_id)
        AND c.deleted_at IS NULL
        AND c.last_message_id IS NOT NULL
        AND c.last_message_at IS NOT NULL
        AND c.last_message_at > GREATEST(
          COALESCE(r.last_read_at, '-infinity'::timestamptz),
          COALESCE(s.read_all_at, '-infinity'::timestamptz),
          COALESCE(m.joined_at, '-infinity'::timestamptz)
        )
      ORDER BY c.server_id, c.last_message_at DESC, c.channel_id
    `,

  ack: async (userId, channelId, readAt) => {
    await db.$executeRaw`
      INSERT INTO read_states AS r (user_id, channel_id, last_read_at)
      VALUES (${userId}::uuid, ${channelId}::uuid, LEAST(${readAt}::timestamptz, now()))
      ON CONFLICT (user_id, channel_id) DO UPDATE SET
        last_read_at = GREATEST(r.last_read_at, EXCLUDED.last_read_at)
    `;
  },

  ackAll: async (userId) => {
    // GREATEST ignora NULL: con read_all_at NULL queda now().
    await db.$executeRaw`
      INSERT INTO user_settings AS s (user_id, read_all_at)
      VALUES (${userId}::uuid, now())
      ON CONFLICT (user_id) DO UPDATE SET
        read_all_at = GREATEST(s.read_all_at, EXCLUDED.read_all_at)
    `;
  },
});

export interface UnreadServer {
  serverId: string;
  channels: Array<{ channelId: string; lastMessageId: string; lastMessageAt: string }>;
}

/** Agrupa las filas (ya ordenadas por servidor) en la forma de GET /read-states. */
export const groupUnreadByServer = (rows: readonly UnreadChannelRow[]): UnreadServer[] => {
  const servers = new Map<string, UnreadServer>();
  for (const row of rows) {
    let server = servers.get(row.serverId);
    if (!server) {
      server = { serverId: row.serverId, channels: [] };
      servers.set(row.serverId, server);
    }
    server.channels.push({
      channelId: row.channelId,
      lastMessageId: row.lastMessageId,
      lastMessageAt: row.lastMessageAt.toISOString(),
    });
  }
  return [...servers.values()];
};
