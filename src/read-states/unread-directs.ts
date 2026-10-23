import { Prisma } from '../generated/prisma/client.js';

export interface UnreadDirectRow {
  conversationId: string;
  lastMessageAt: Date;
  /** DMs recibidos posteriores al punto de lectura. */
  unreadCount: number;
}

/**
 * Conversaciones del usuario con su punto de lectura: la base de "DM sin leer"
 * (unreadDirects) y del historial de DMs (`read`), la contraparte de
 * channelReadPoints para conversaciones (un "canal sin servidor"):
 * - punto de lectura (`read_point`) = GREATEST(direct_read_states.last_read_at,
 *   user_settings.read_all_at), con cada NULL como -infinity. No hay joined_at:
 *   el primer DM ya cuenta como sin leer;
 * - solo conversaciones de las que el usuario es participante.
 *
 * Un DM está sin leer si su created_at > read_point (leído si <=). Columnas:
 * conversation_id, last_message_at y read_point. Es una subconsulta simple:
 * PostgreSQL la aplana y la junta por PK con direct_inbox.
 */
export const directReadPoints = (userId: string): Prisma.Sql => Prisma.sql`
  SELECT
    dc.conversation_id,
    dc.last_message_at,
    GREATEST(
      COALESCE(r.last_read_at, '-infinity'::timestamptz),
      COALESCE(s.read_all_at, '-infinity'::timestamptz)
    ) AS read_point
  FROM direct_conversations dc
  LEFT JOIN direct_read_states r
    ON r.user_id = ${userId}::uuid AND r.conversation_id = dc.conversation_id
  LEFT JOIN user_settings s ON s.user_id = ${userId}::uuid
  WHERE ${userId}::uuid IN (dc.first_user_id, dc.second_user_id)
`;

/**
 * Conversaciones de DM sin leer del usuario (opcionalmente una sola). Es la
 * única definición de "DM sin leer" del servicio, sobre directReadPoints: un DM
 * está sin leer si su created_at > punto de lectura; la conversación, si tiene
 * al menos uno (unreadCount > 0).
 *
 * Cuenta sobre direct_inbox con el índice (recipient_id, conversation_id,
 * created_at). La usan GET /read-states, el ack de DM, la proyección y el push.
 */
export const unreadDirects = (userId: string, conversationId?: string): Prisma.Sql => Prisma.sql`
  SELECT
    dp.conversation_id::text AS "conversationId",
    dp.last_message_at AS "lastMessageAt",
    count(*)::int AS "unreadCount"
  FROM direct_inbox i
  JOIN (${directReadPoints(userId)}) dp ON dp.conversation_id = i.conversation_id
  WHERE i.recipient_id = ${userId}::uuid
    AND i.created_at > dp.read_point
    ${conversationId === undefined ? Prisma.empty : Prisma.sql`AND i.conversation_id = ${conversationId}::uuid`}
  GROUP BY dp.conversation_id, dp.last_message_at
`;
