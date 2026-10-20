import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { unreadDirects } from './unread-directs.js';
import type { UnreadDirectRow } from './unread-directs.js';

export type { UnreadDirectRow } from './unread-directs.js';

export type ReadStatesDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

export interface UnreadChannelRow {
  serverId: string;
  channelId: string;
  lastMessageId: string;
  lastMessageAt: Date;
  /** Menciones del usuario en el canal posteriores al punto de lectura. */
  mentionCount: number;
}

export interface AckResult {
  /** last_read_at efectivo que quedó guardado. */
  lastReadAt: Date;
  /** Menciones del canal que siguen sin leer después del ack. */
  mentionCount: number;
}

export interface DirectAckResult {
  /** last_read_at efectivo que quedó guardado en la conversación. */
  lastReadAt: Date;
  /** DMs de la conversación que siguen sin leer después del ack. */
  unreadCount: number;
}

export interface ReadStatesRepository {
  /** Canales sin leer del usuario, ordenados por servidor y actividad (más reciente primero). */
  listUnread(userId: string): Promise<UnreadChannelRow[]>;
  /**
   * Avanza el señalador del canal a min(readAt, now()); nunca retrocede.
   * Devuelve el last_read_at efectivo que quedó guardado y las menciones que
   * siguen sin leer en el canal.
   */
  ack(userId: string, channelId: string, readAt: Date): Promise<AckResult>;
  /**
   * Marca todo como leído hasta now(), canales y DMs; nunca retrocede. Devuelve
   * el read_all_at guardado.
   */
  ackAll(userId: string): Promise<Date>;
  /** Conversaciones de DM sin leer del usuario, de la más reciente a la más vieja. */
  listUnreadDirects(userId: string): Promise<UnreadDirectRow[]>;
  /**
   * Avanza el punto de lectura del usuario en la conversación a min(readAt,
   * now()); nunca retrocede. null si el usuario no es participante (o la
   * conversación no existe).
   */
  ackDirect(userId: string, conversationId: string, readAt: Date): Promise<DirectAckResult | null>;
}

const requireRow = <T>(row: T | undefined): T => {
  if (!row) throw new Error('upsert returned no row');
  return row;
};

/**
 * Canales sin leer del usuario (opcionalmente uno solo), con su mentionCount.
 * Es la única definición de "sin leer" del servicio:
 * - punto de lectura (`p.read_point`) = GREATEST(last_read_at, read_all_at,
 *   joined_at), con cada NULL como -infinity (nunca leyó / nunca marcó todo);
 * - el canal está sin leer si last_message_at > read_point, y una mención si
 *   su created_at > read_point;
 * - solo membresías abiertas de servidores no borrados, y canales vivos con
 *   server_id y actividad conocidos (el JOIN por server_id descarta los NULL).
 *
 * Una mención sin leer implica canal sin leer (su mensaje es <= last_message_at),
 * así que contarlas solo en estas filas no pierde ninguna. El conteo usa el
 * índice (user_id, channel_id, created_at) de mentions. También la usa el push
 * (mentionCount actual del canal).
 */
export const unreadChannels = (userId: string, channelId?: string): Prisma.Sql => Prisma.sql`
  SELECT
    c.server_id::text AS "serverId",
    c.channel_id::text AS "channelId",
    c.last_message_id::text AS "lastMessageId",
    c.last_message_at AS "lastMessageAt",
    (
      SELECT count(*)::int FROM mentions mn
      WHERE mn.user_id = m.user_id
        AND mn.channel_id = c.channel_id
        AND mn.created_at > p.read_point
    ) AS "mentionCount"
  FROM server_memberships m
  JOIN channels c ON c.server_id = m.server_id
  LEFT JOIN read_states r ON r.user_id = m.user_id AND r.channel_id = c.channel_id
  LEFT JOIN user_settings s ON s.user_id = m.user_id
  CROSS JOIN LATERAL (
    SELECT GREATEST(
      COALESCE(r.last_read_at, '-infinity'::timestamptz),
      COALESCE(s.read_all_at, '-infinity'::timestamptz),
      COALESCE(m.joined_at, '-infinity'::timestamptz)
    ) AS read_point
  ) p
  WHERE m.user_id = ${userId}::uuid
    AND m.left_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = m.server_id)
    AND c.deleted_at IS NULL
    AND c.last_message_id IS NOT NULL
    AND c.last_message_at IS NOT NULL
    AND c.last_message_at > p.read_point
    ${channelId === undefined ? Prisma.empty : Prisma.sql`AND c.channel_id = ${channelId}::uuid`}
`;

/**
 * SQL directo (como src/projections/projections.ts): Prisma no expresa el
 * GREATEST con -infinity ni el upsert con GREATEST/LEAST. Parámetros con cast
 * explícito porque el driver los envía como texto.
 */
export const createReadStatesRepository = (db: ReadStatesDb): ReadStatesRepository => ({
  /** Ordenados por servidor y por actividad, del más reciente al más viejo. */
  listUnread: (userId) =>
    db.$queryRaw<UnreadChannelRow[]>`
      ${unreadChannels(userId)}
      ORDER BY c.server_id, c.last_message_at DESC, c.channel_id
    `,

  ack: async (userId, channelId, readAt) => {
    // Sin WHERE en el DO UPDATE: RETURNING siempre devuelve la fila.
    const [row] = await db.$queryRaw<Array<{ lastReadAt: Date }>>`
      INSERT INTO read_states AS r (user_id, channel_id, last_read_at)
      VALUES (${userId}::uuid, ${channelId}::uuid, LEAST(${readAt}::timestamptz, now()))
      ON CONFLICT (user_id, channel_id) DO UPDATE SET
        last_read_at = GREATEST(r.last_read_at, EXCLUDED.last_read_at)
      RETURNING r.last_read_at AS "lastReadAt"
    `;
    // Después del upsert (sentencia aparte, ya commiteada): un canal que dejó de
    // estar sin leer no aparece y le quedan 0 menciones.
    const [remaining] = await db.$queryRaw<Array<{ mentionCount: number }>>`
      SELECT u."mentionCount" FROM (${unreadChannels(userId, channelId)}) u
    `;
    return { lastReadAt: requireRow(row).lastReadAt, mentionCount: remaining?.mentionCount ?? 0 };
  },

  ackAll: async (userId) => {
    // GREATEST ignora NULL: con read_all_at NULL queda now().
    const [row] = await db.$queryRaw<Array<{ readAllAt: Date }>>`
      INSERT INTO user_settings AS s (user_id, read_all_at)
      VALUES (${userId}::uuid, now())
      ON CONFLICT (user_id) DO UPDATE SET
        read_all_at = GREATEST(s.read_all_at, EXCLUDED.read_all_at)
      RETURNING s.read_all_at AS "readAllAt"
    `;
    return requireRow(row).readAllAt;
  },

  listUnreadDirects: (userId) =>
    db.$queryRaw<UnreadDirectRow[]>`
      ${unreadDirects(userId)}
      ORDER BY dc.last_message_at DESC, dc.conversation_id
    `,

  ackDirect: async (userId, conversationId, readAt) => {
    // Upsert solo si es participante: sin fila devuelta, no lo es (o no existe).
    const [row] = await db.$queryRaw<Array<{ lastReadAt: Date }>>`
      INSERT INTO direct_read_states AS r (user_id, conversation_id, last_read_at)
      SELECT ${userId}::uuid, ${conversationId}::uuid, LEAST(${readAt}::timestamptz, now())
      WHERE EXISTS (
        SELECT 1 FROM direct_conversations
        WHERE conversation_id = ${conversationId}::uuid
          AND ${userId}::uuid IN (first_user_id, second_user_id)
      )
      ON CONFLICT (user_id, conversation_id) DO UPDATE SET
        last_read_at = GREATEST(r.last_read_at, EXCLUDED.last_read_at)
      RETURNING r.last_read_at AS "lastReadAt"
    `;
    if (!row) return null;
    // Como en el ack de canal: una conversación que dejó de estar sin leer no
    // aparece y le quedan 0.
    const [remaining] = await db.$queryRaw<UnreadDirectRow[]>`
      ${unreadDirects(userId, conversationId)}
    `;
    return { lastReadAt: row.lastReadAt, unreadCount: remaining?.unreadCount ?? 0 };
  },
});

export interface UnreadServer {
  serverId: string;
  channels: Array<{
    channelId: string;
    lastMessageId: string;
    lastMessageAt: string;
    mentionCount: number;
  }>;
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
      mentionCount: row.mentionCount,
    });
  }
  return [...servers.values()];
};

export interface UnreadDirect {
  conversationId: string;
  lastMessageAt: string;
  unreadCount: number;
}

/** Filas de unreadDirects en la forma de `directs` de GET /read-states. */
export const toUnreadDirects = (rows: readonly UnreadDirectRow[]): UnreadDirect[] =>
  rows.map((row) => ({
    conversationId: row.conversationId,
    lastMessageAt: row.lastMessageAt.toISOString(),
    unreadCount: row.unreadCount,
  }));
