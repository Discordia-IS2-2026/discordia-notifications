import { Prisma } from '../generated/prisma/client.js';

export interface UnreadDirectRow {
  conversationId: string;
  lastMessageAt: Date;
  /** DMs recibidos posteriores al punto de lectura. */
  unreadCount: number;
}

/**
 * Conversaciones de DM sin leer del usuario (opcionalmente una sola). Es la
 * única definición de "DM sin leer" del servicio, la contraparte de
 * unreadChannels para conversaciones (un "canal sin servidor"):
 * - punto de lectura = GREATEST(direct_read_states.last_read_at,
 *   user_settings.read_all_at), con cada NULL como -infinity. No hay joined_at:
 *   el primer DM ya cuenta como sin leer;
 * - un DM está sin leer si su created_at > punto de lectura; la conversación,
 *   si tiene al menos uno (unreadCount > 0);
 * - solo conversaciones de las que el usuario es participante.
 *
 * Cuenta sobre direct_inbox con el índice (recipient_id, conversation_id,
 * created_at). La usan GET /read-states, el ack de DM y la proyección.
 */
export const unreadDirects = (userId: string, conversationId?: string): Prisma.Sql => Prisma.sql`
  SELECT
    dc.conversation_id::text AS "conversationId",
    dc.last_message_at AS "lastMessageAt",
    count(*)::int AS "unreadCount"
  FROM direct_inbox i
  JOIN direct_conversations dc ON dc.conversation_id = i.conversation_id
  LEFT JOIN direct_read_states r
    ON r.user_id = i.recipient_id AND r.conversation_id = i.conversation_id
  LEFT JOIN user_settings s ON s.user_id = i.recipient_id
  WHERE i.recipient_id = ${userId}::uuid
    AND ${userId}::uuid IN (dc.first_user_id, dc.second_user_id)
    AND i.created_at > GREATEST(
      COALESCE(r.last_read_at, '-infinity'::timestamptz),
      COALESCE(s.read_all_at, '-infinity'::timestamptz)
    )
    ${conversationId === undefined ? Prisma.empty : Prisma.sql`AND i.conversation_id = ${conversationId}::uuid`}
  GROUP BY dc.conversation_id, dc.last_message_at
`;
