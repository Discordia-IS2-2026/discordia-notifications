import { Prisma } from '../generated/prisma/client.js';
import { unreadDirects } from '../read-states/unread-directs.js';
import type { UnreadDirectRow } from '../read-states/unread-directs.js';
import type {
  ChannelDeletedEvent,
  DmCreatedEvent,
  MembershipAddedEvent,
  MembershipRevokedEvent,
  MessageCreatedEvent,
  MessageDeletedEvent,
  ServerDeletedEvent,
  ServerReactivatedEvent,
  ServerSuspendedEvent,
  ServerUpdatedEvent,
} from '../events/schemas.js';

export type Tx = Prisma.TransactionClient;

/**
 * Cada función aplica un evento dentro de la transacción recibida y devuelve
 * cuántas filas cambió: 0 significa que el evento llegó tarde (desorden) o no
 * tenía nada que cambiar. Todas son idempotentes por sí mismas; la
 * deduplicación por eventId la hace el procesador (processed_events).
 *
 * Los parámetros llevan cast explícito (::uuid, ::timestamptz) porque el driver
 * los envía como texto.
 */

/**
 * Serializa, dentro de la transacción, los eventos del mismo servidor: sin
 * esto, un membership.added concurrente con server.deleted podría insertar una
 * membresía abierta que el UPDATE de server.deleted no llega a ver.
 */
export const lockServer = async (tx: Tx, serverId: string): Promise<void> => {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${serverId}::text, 0))`;
};

/** Upsert si joinedAt es más nuevo que el último evento aplicado; no revive servers borrados. */
export const applyMembershipAdded = async (
  tx: Tx,
  { payload: { serverId, userId, joinedAt } }: MembershipAddedEvent,
): Promise<number> => {
  await lockServer(tx, serverId);
  return tx.$executeRaw`
    INSERT INTO server_memberships (user_id, server_id, joined_at, left_at, occurred_at)
    SELECT ${userId}::uuid, ${serverId}::uuid, ${joinedAt}::timestamptz, NULL, ${joinedAt}::timestamptz
    WHERE NOT EXISTS (SELECT 1 FROM deleted_servers WHERE server_id = ${serverId}::uuid)
    ON CONFLICT (user_id, server_id) DO UPDATE SET
      joined_at = EXCLUDED.joined_at,
      left_at = NULL,
      occurred_at = EXCLUDED.occurred_at
    WHERE server_memberships.occurred_at < EXCLUDED.occurred_at
  `;
};

/**
 * Upsert si revokedAt es más nuevo. Sin fila previa se inserta cerrada y con
 * joined_at NULL: así un added más viejo que llegue después no la reabre.
 *
 * Si se aplicó, borra las preferencias de notificación del usuario en ese servidor
 * (ADR 0005): al volver a entrar arranca con el default. Un revoked tardío (0 filas)
 * no las toca, porque el usuario pudo haber vuelto después.
 */
export const applyMembershipRevoked = async (
  tx: Tx,
  { payload: { serverId, userId, revokedAt } }: MembershipRevokedEvent,
): Promise<number> => {
  await lockServer(tx, serverId);
  const changed = await tx.$executeRaw`
    INSERT INTO server_memberships (user_id, server_id, joined_at, left_at, occurred_at)
    VALUES (${userId}::uuid, ${serverId}::uuid, NULL, ${revokedAt}::timestamptz, ${revokedAt}::timestamptz)
    ON CONFLICT (user_id, server_id) DO UPDATE SET
      left_at = EXCLUDED.left_at,
      occurred_at = EXCLUDED.occurred_at
    WHERE server_memberships.occurred_at < EXCLUDED.occurred_at
  `;
  if (changed === 0) return 0;
  const settings = await tx.$executeRaw`
    DELETE FROM notification_settings
    WHERE user_id = ${userId}::uuid AND server_id = ${serverId}::uuid
  `;
  return changed + settings;
};

/** Registra el borrado, cierra las membresías abiertas y marca los canales conocidos. */
export const applyServerDeleted = async (
  tx: Tx,
  { payload: { serverId, deletedAt } }: ServerDeletedEvent,
): Promise<number> => {
  await lockServer(tx, serverId);
  const inserted = await tx.$executeRaw`
    INSERT INTO deleted_servers (server_id, deleted_at)
    VALUES (${serverId}::uuid, ${deletedAt}::timestamptz)
    ON CONFLICT (server_id) DO NOTHING
  `;
  const closedMemberships = await tx.$executeRaw`
    UPDATE server_memberships
    SET left_at = ${deletedAt}::timestamptz,
        occurred_at = GREATEST(occurred_at, ${deletedAt}::timestamptz)
    WHERE server_id = ${serverId}::uuid AND left_at IS NULL
  `;
  const deletedChannels = await tx.$executeRaw`
    UPDATE channels
    SET deleted_at = ${deletedAt}::timestamptz
    WHERE server_id = ${serverId}::uuid AND deleted_at IS NULL
  `;
  const purged = await purgeChannelReadData(
    tx,
    Prisma.sql`SELECT channel_id FROM channels WHERE server_id = ${serverId}::uuid`,
  );
  // La suspensión ya no tiene sentido: deleted_servers es lo que vale de acá en más.
  const suspensions = await tx.$executeRaw`
    DELETE FROM server_suspensions WHERE server_id = ${serverId}::uuid
  `;
  // Ni las preferencias de notificación del servidor y sus canales (ADR 0005).
  const settings = await tx.$executeRaw`
    DELETE FROM notification_settings WHERE server_id = ${serverId}::uuid
  `;
  const updates = await tx.$executeRaw`
    DELETE FROM server_updates WHERE server_id = ${serverId}::uuid
  `;
  return inserted + closedMemberships + deletedChannels + purged + suspensions + settings + updates;
};

/**
 * Borrado permanente (US "Eliminar servidor desde el backoffice"): de un canal
 * borrado solo queda la lápida (channel_id, server_id, deleted_at), que hace
 * falta para que un evento tardío no lo reviva. Se borran los señaladores de
 * lectura de todos los usuarios, sus menciones y el puntero al último mensaje,
 * que messaging ya purgó.
 */
const purgeChannelReadData = async (tx: Tx, channelIds: Prisma.Sql): Promise<number> => {
  const readStates = await tx.$executeRaw`
    DELETE FROM read_states WHERE channel_id IN (${channelIds})
  `;
  const pointers = await tx.$executeRaw`
    UPDATE channels SET last_message_id = NULL, last_message_at = NULL
    WHERE channel_id IN (${channelIds}) AND last_message_id IS NOT NULL
  `;
  // Las menciones apuntan a mensajes que messaging ya purga: no quedan ni los ids.
  const mentions = await tx.$executeRaw`
    DELETE FROM mentions WHERE channel_id IN (${channelIds})
  `;
  // Ídem las lápidas de sus mensajes borrados: el canal ya es una lápida entera.
  const deletedMessages = await tx.$executeRaw`
    DELETE FROM deleted_messages WHERE channel_id IN (${channelIds})
  `;
  return readStates + pointers + mentions + deletedMessages;
};

/**
 * Último estado de suspensión del servidor. Solo un evento más nuevo que el
 * último aplicado lo cambia: un server.suspended que llega tarde después del
 * server.reactivated (o al revés) no deja el servidor en el estado equivocado.
 */
const applyServerSuspension = async (
  tx: Tx,
  serverId: string,
  suspended: boolean,
  occurredAt: Date,
): Promise<number> => {
  await lockServer(tx, serverId);
  // Un evento de suspensión que llega después del borrado no recrea la fila.
  return tx.$executeRaw`
    INSERT INTO server_suspensions (server_id, suspended, occurred_at)
    SELECT ${serverId}::uuid, ${suspended}::boolean, ${occurredAt}::timestamptz
    WHERE NOT EXISTS (SELECT 1 FROM deleted_servers WHERE server_id = ${serverId}::uuid)
    ON CONFLICT (server_id) DO UPDATE SET
      suspended = EXCLUDED.suspended,
      occurred_at = EXCLUDED.occurred_at
    WHERE server_suspensions.occurred_at < EXCLUDED.occurred_at
  `;
};

export const applyServerSuspended = (
  tx: Tx,
  { payload: { serverId, suspendedAt } }: ServerSuspendedEvent,
): Promise<number> => applyServerSuspension(tx, serverId, true, suspendedAt);

export const applyServerReactivated = (
  tx: Tx,
  { payload: { serverId, reactivatedAt } }: ServerReactivatedEvent,
): Promise<number> => applyServerSuspension(tx, serverId, false, reactivatedAt);

/**
 * Orden de las ediciones de configuración (server.updated): 1 si el evento es
 * más nuevo que el último aplicado y hay que reemitirlo, 0 si llegó tarde o el
 * servidor ya se borró. No guarda nombre ni imágenes (la fuente es servers).
 */
export const applyServerUpdated = async (
  tx: Tx,
  { payload: { serverId, updatedAt } }: ServerUpdatedEvent,
): Promise<number> => {
  await lockServer(tx, serverId);
  return tx.$executeRaw`
    INSERT INTO server_updates (server_id, updated_at)
    SELECT ${serverId}::uuid, ${updatedAt}::timestamptz
    WHERE NOT EXISTS (SELECT 1 FROM deleted_servers WHERE server_id = ${serverId}::uuid)
    ON CONFLICT (server_id) DO UPDATE SET updated_at = EXCLUDED.updated_at
    WHERE server_updates.updated_at < EXCLUDED.updated_at
  `;
};

/** Lápida del canal: el primer deletedAt y el primer serverId conocidos se conservan. */
export const applyChannelDeleted = async (
  tx: Tx,
  { payload: { serverId, channelId, deletedAt } }: ChannelDeletedEvent,
): Promise<number> => {
  await lockServer(tx, serverId);
  const tombstone = await tx.$executeRaw`
    INSERT INTO channels (channel_id, server_id, deleted_at)
    VALUES (${channelId}::uuid, ${serverId}::uuid, ${deletedAt}::timestamptz)
    ON CONFLICT (channel_id) DO UPDATE SET
      deleted_at = COALESCE(channels.deleted_at, EXCLUDED.deleted_at),
      server_id = COALESCE(channels.server_id, EXCLUDED.server_id)
    WHERE channels.deleted_at IS NULL OR channels.server_id IS NULL
  `;
  const settings = await tx.$executeRaw`
    DELETE FROM notification_settings
    WHERE scope_type = 'channel' AND scope_id = ${channelId}::uuid
  `;
  return (
    tombstone + settings + (await purgeChannelReadData(tx, Prisma.sql`SELECT ${channelId}::uuid`))
  );
};

/** Fila de channels tal como quedó después del upsert de message.created. */
export interface ChannelRow {
  serverId: string | null;
  lastMessageId: string;
  lastMessageAt: Date;
  deletedAt: Date | null;
}

/** Lo que decide si un canal puede notificar: su servidor y si está borrado. */
export type ChannelState = Pick<ChannelRow, 'serverId' | 'deletedAt'>;

/**
 * Canal al que se le puede avisar: con server_id conocido y sin borrar (un
 * server.deleted también marca deleted_at en sus canales). Es la única condición
 * para channel.activity y para las menciones.
 */
export const isLiveChannel = <T extends ChannelState>(
  channel: T,
): channel is T & { serverId: string } => channel.serverId !== null && channel.deletedAt === null;

export interface MessageCreatedResult {
  /** Filas cambiadas (canal + señalador del autor + menciones): 0 = evento tardío. */
  changed: number;
  /**
   * El canal como quedó, solo si este evento avanzó su último mensaje. null si
   * no lo avanzó (llegó tarde, o solo completó server_id).
   */
  advanced: ChannelRow | null;
  /**
   * Usuarios a los que se les insertó una fila en mentions (efecto
   * mention.received), con el server_id del canal. null si no hubo ninguna.
   */
  mentioned: { serverId: string; userIds: string[] } | null;
}

/**
 * Persiste una fila en `mentions` por usuario mencionado (una notificación por
 * usuario), idempotente por `(user_id, message_id)`. Excluye al autor (la
 * auto-mención no notifica) y deduplica. Devuelve los ids que efectivamente se
 * insertaron: en una reentrega (eventId ya procesado) la proyección ni se llama.
 * El caller decide si el canal está vivo (`isLiveChannel`).
 *
 * `string_to_array` + `unnest` evitan mandar un array como parámetro (el driver
 * envía texto): solo se pasan escalares con cast explícito.
 */
export const applyMentions = async (
  tx: Tx,
  { messageId, channelId, authorId, createdAt, mentions }: MessageCreatedEvent,
  serverId: string,
): Promise<string[]> => {
  const recipients = [...new Set(mentions)].filter((userId) => userId !== authorId);
  if (recipients.length === 0) return [];

  const rows = await tx.$queryRaw<Array<{ userId: string }>>`
    INSERT INTO mentions (user_id, message_id, server_id, channel_id, author_id, created_at)
    SELECT recipient::uuid, ${messageId}::uuid, ${serverId}::uuid, ${channelId}::uuid,
           ${authorId}::uuid, ${createdAt}::timestamptz
    FROM unnest(string_to_array(${recipients.join(',')}, ',')) AS recipients(recipient)
    ON CONFLICT (user_id, message_id) DO NOTHING
    RETURNING user_id::text AS "userId"
  `;
  return rows.map((row) => row.userId);
};

/**
 * Avanza la última actividad del canal solo con un mensaje más nuevo, completa
 * server_id si todavía no se conocía, avanza el señalador del autor (su propio
 * mensaje no le deja el canal como no leído) y persiste las menciones si el
 * canal, tal como quedó, está vivo (`isLiveChannel`). Las menciones de un
 * mensaje viejo (que no avanza el canal) también se guardan.
 *
 * Si el server_id resultante corresponde a un servidor ya borrado, el canal
 * nace (o queda) borrado: server.deleted solo pudo marcar los canales que ya
 * existían cuando llegó.
 */
export const applyMessageCreated = async (
  tx: Tx,
  event: MessageCreatedEvent,
): Promise<MessageCreatedResult> => {
  const { channelId, messageId, authorId, createdAt, serverId } = event;
  const knownServerId = serverId ?? null;
  if (knownServerId) await lockServer(tx, knownServerId);

  // Un message.created que llega después del borrado del canal (ni la outbox ni
  // RabbitMQ garantizan orden) no recrea punteros ni señaladores de un contenido
  // que ya se borró: se registra como procesado sin cambios. Ídem, si el mensaje ya
  // se borró (message.deleted aplicado antes: reintento o desorden), la actividad del
  // canal cuenta como siempre pero sus menciones no vuelven (`messageDeleted`).
  const [gone] = await tx.$queryRaw<{ gone: boolean; messageDeleted?: boolean }[]>`
    SELECT
      EXISTS (
        SELECT 1 FROM channels WHERE channel_id = ${channelId}::uuid AND deleted_at IS NOT NULL
      ) AS gone,
      EXISTS (
        SELECT 1 FROM deleted_messages WHERE message_id = ${messageId}::uuid
      ) AS "messageDeleted"
  `;
  if (gone?.gone) return { changed: 0, advanced: null, mentioned: null };

  // RETURNING solo devuelve la fila si el upsert la tocó. Que el último mensaje
  // sea el de este evento distingue "avanzó" de "solo completó server_id".
  const channelRows = await tx.$queryRaw<ChannelRow[]>`
    INSERT INTO channels AS c (channel_id, server_id, last_message_id, last_message_at, deleted_at)
    VALUES (
      ${channelId}::uuid,
      ${knownServerId}::uuid,
      ${messageId}::uuid,
      ${createdAt}::timestamptz,
      (SELECT deleted_at FROM deleted_servers WHERE server_id = ${knownServerId}::uuid)
    )
    ON CONFLICT (channel_id) DO UPDATE SET
      last_message_id = CASE
        WHEN c.last_message_at IS NULL OR EXCLUDED.last_message_at > c.last_message_at
          THEN EXCLUDED.last_message_id
        ELSE c.last_message_id
      END,
      last_message_at = CASE
        WHEN c.last_message_at IS NULL OR EXCLUDED.last_message_at > c.last_message_at
          THEN EXCLUDED.last_message_at
        ELSE c.last_message_at
      END,
      server_id = COALESCE(c.server_id, EXCLUDED.server_id),
      deleted_at = COALESCE(
        c.deleted_at,
        (SELECT ds.deleted_at FROM deleted_servers ds
          WHERE ds.server_id = COALESCE(c.server_id, EXCLUDED.server_id))
      )
    WHERE c.last_message_at IS NULL
       OR EXCLUDED.last_message_at > c.last_message_at
       OR (c.server_id IS NULL AND EXCLUDED.server_id IS NOT NULL)
    RETURNING
      c.server_id::text AS "serverId",
      c.last_message_id::text AS "lastMessageId",
      c.last_message_at AS "lastMessageAt",
      c.deleted_at AS "deletedAt"
  `;
  const channel = channelRows[0];
  if (channel?.deletedAt) {
    // Nació (o quedó) borrado porque su servidor ya se había borrado: solo la lápida.
    await purgeChannelReadData(tx, Prisma.sql`SELECT ${channelId}::uuid`);
    return { changed: channelRows.length, advanced: null, mentioned: null };
  }
  const advanced =
    channel &&
    channel.lastMessageId.toLowerCase() === messageId.toLowerCase() &&
    channel.lastMessageAt.getTime() === createdAt.getTime()
      ? channel
      : null;

  const readStateChanges = await tx.$executeRaw`
    INSERT INTO read_states AS r (user_id, channel_id, last_read_at)
    VALUES (${authorId}::uuid, ${channelId}::uuid, ${createdAt}::timestamptz)
    ON CONFLICT (user_id, channel_id) DO UPDATE SET
      last_read_at = GREATEST(r.last_read_at, EXCLUDED.last_read_at)
    WHERE r.last_read_at < EXCLUDED.last_read_at
  `;

  const mentioned = gone?.messageDeleted
    ? null
    : await applyMentionsIfLive(tx, event, channel ?? null);

  return {
    changed: channelRows.length + readStateChanges + (mentioned?.userIds.length ?? 0),
    advanced,
    mentioned,
  };
};

/**
 * Estado del canal para decidir las menciones: la fila del upsert si la tocó;
 * si no (mensaje viejo), la que ya estaba. La fila siempre existe después del
 * upsert y la transacción ve sus propios cambios.
 */
const applyMentionsIfLive = async (
  tx: Tx,
  event: MessageCreatedEvent,
  upserted: ChannelState | null,
): Promise<MessageCreatedResult['mentioned']> => {
  if (!event.mentions.some((userId) => userId !== event.authorId)) return null;

  const channel =
    upserted ??
    (
      await tx.$queryRaw<ChannelState[]>`
        SELECT server_id::text AS "serverId", deleted_at AS "deletedAt"
        FROM channels WHERE channel_id = ${event.channelId}::uuid
      `
    )[0];
  if (!channel || !isLiveChannel(channel)) return null;

  const userIds = await applyMentions(tx, event, channel.serverId);
  return userIds.length > 0 ? { serverId: channel.serverId, userIds } : null;
};

/** Un mencionado al que el borrado le cambió las menciones sin leer de ese canal. */
export interface MentionCountChange {
  userId: string;
  /** Punto de lectura efectivo del canal (el mismo que devuelve el ack). */
  lastReadAt: Date;
  /** Menciones del canal que le siguen sin leer, ya sin la del mensaje borrado. */
  mentionCount: number;
}

export interface MessageDeletedResult {
  /** Filas cambiadas (lápida + menciones borradas): 0 = repetido o ya borrado. */
  changed: number;
  /** Solo los que tenían esa mención sin leer: su contador bajó. */
  unreadChanges: MentionCountChange[];
}

/**
 * message.deleted (H-11): las menciones del mensaje salen del historial y de los
 * contadores de todos los mencionados (también @everyone, que se guarda expandido
 * por usuario, y en hilos, que son canales). Deja una lápida para que un
 * message.created que llegue después no las vuelva a guardar.
 *
 * El resto queda como estaba: `channels.last_message_*` no se recalcula (notifications
 * no conoce el mensaje anterior del canal), así que si era el último el canal sigue
 * "sin leer" hasta el próximo ack, como con cualquier mensaje.
 *
 * Para los que tenían la mención sin leer devuelve su punto de lectura y el nuevo
 * mentionCount del canal (para read_state.updated). Dos sentencias a propósito: en
 * un mismo statement, el conteo vería las filas de antes del DELETE.
 */
export const applyMessageDeleted = async (
  tx: Tx,
  { channelId, messageId, serverId }: MessageDeletedEvent,
): Promise<MessageDeletedResult> => {
  const lockId =
    serverId ??
    (
      await tx.$queryRaw<{ serverId: string | null }[]>`
        SELECT server_id::text AS "serverId" FROM channels WHERE channel_id = ${channelId}::uuid
      `
    )[0]?.serverId;
  // El mismo lock que message.created: un created y un deleted del mismo mensaje
  // procesados a la vez no se cruzan (la lápida o las menciones, nunca ambas).
  if (lockId) await lockServer(tx, lockId);

  const tombstone = await tx.$executeRaw`
    INSERT INTO deleted_messages (message_id, channel_id)
    VALUES (${messageId}::uuid, ${channelId}::uuid)
    ON CONFLICT (message_id) DO NOTHING
  `;
  const removed = await tx.$queryRaw<{ userId: string; createdAt: Date }[]>`
    DELETE FROM mentions
    WHERE message_id = ${messageId}::uuid AND channel_id = ${channelId}::uuid
    RETURNING user_id::text AS "userId", created_at AS "createdAt"
  `;
  if (removed.length === 0) return { changed: tombstone, unreadChanges: [] };
  // Todas las filas son del mismo mensaje: el mismo created_at.
  const mentionedAt = removed[0]!.createdAt;

  // Punto de lectura efectivo como channelReadPoints (último ack, ack-all o ingreso),
  // solo de membresías abiertas en un canal vivo; la mención contaba si era posterior.
  const userIds = removed.map((row) => row.userId).join(',');
  const changes = await tx.$queryRaw<
    Array<{ userId: string; readPoint: Date; mentionCount: number }>
  >`
    WITH points AS (
      SELECT
        m.user_id,
        GREATEST(
          COALESCE(r.last_read_at, '-infinity'::timestamptz),
          COALESCE(s.read_all_at, '-infinity'::timestamptz),
          COALESCE(m.joined_at, '-infinity'::timestamptz)
        ) AS read_point
      FROM channels c
      JOIN server_memberships m ON m.server_id = c.server_id AND m.left_at IS NULL
      LEFT JOIN read_states r ON r.user_id = m.user_id AND r.channel_id = c.channel_id
      LEFT JOIN user_settings s ON s.user_id = m.user_id
      WHERE c.channel_id = ${channelId}::uuid
        AND c.deleted_at IS NULL
        AND m.user_id IN (
          SELECT unnest(string_to_array(${userIds}, ','))::uuid
        )
    )
    SELECT
      p.user_id::text AS "userId",
      -- Un punto -infinity (nunca leyó, sin ingreso conocido) no se puede mandar: epoch
      -- es igual de "nada leído" para el cliente.
      GREATEST(p.read_point, 'epoch'::timestamptz) AS "readPoint",
      (
        SELECT count(*)::int FROM mentions mn
        WHERE mn.user_id = p.user_id AND mn.channel_id = ${channelId}::uuid
          AND mn.created_at > p.read_point
      ) AS "mentionCount"
    FROM points p
    WHERE ${mentionedAt}::timestamptz > p.read_point
  `;
  return {
    changed: tombstone + removed.length,
    unreadChanges: changes.map((row) => ({
      userId: row.userId,
      lastReadAt: row.readPoint,
      mentionCount: row.mentionCount,
    })),
  };
};

export interface DmCreatedResult {
  /** Filas cambiadas (conversación + señalador del remitente + DM recibido): 0 = tardío o repetido. */
  changed: number;
  /** true si se guardó la fila del destinatario: es un DM nuevo para él. */
  delivered: boolean;
  /** Si el DM avanzó el punto de lectura del remitente: cómo quedó y lo que le queda sin leer. */
  senderRead: { lastReadAt: Date; unreadCount: number } | null;
}

/**
 * La conversación guardada con exactamente estos dos participantes. Messaging
 * deriva conversationId del par, así que no coincidir es un evento inconsistente:
 * no se le guarda nada a nadie.
 */
const sameParticipants = (conversationId: string, senderId: string, recipientId: string) =>
  Prisma.sql`EXISTS (
    SELECT 1 FROM direct_conversations
    WHERE conversation_id = ${conversationId}::uuid
      AND first_user_id = LEAST(${senderId}::uuid, ${recipientId}::uuid)
      AND second_user_id = GREATEST(${senderId}::uuid, ${recipientId}::uuid)
  )`;

/**
 * dm.created, con el mismo patrón que applyMessageCreated (una conversación es
 * un "canal sin servidor"):
 * - upsert de la conversación: last_message_at solo avanza (soporta desorden);
 * - el remitente avanza su propio punto de lectura (su DM no le queda sin leer);
 * - una fila en direct_inbox para el destinatario, idempotente por
 *   (recipient_id, message_id).
 *
 * Sin lock: a diferencia de los eventos de servidor, no hay un invariante entre
 * tablas que proteger, y cada sentencia es un upsert atómico de una fila.
 */
export const applyDmCreated = async (
  tx: Tx,
  { conversationId, messageId, senderId, recipientId, createdAt }: DmCreatedEvent,
): Promise<DmCreatedResult> => {
  const conversationChanges = await tx.$executeRaw`
    INSERT INTO direct_conversations AS dc
      (conversation_id, first_user_id, second_user_id, last_message_at)
    VALUES (
      ${conversationId}::uuid,
      LEAST(${senderId}::uuid, ${recipientId}::uuid),
      GREATEST(${senderId}::uuid, ${recipientId}::uuid),
      ${createdAt}::timestamptz
    )
    ON CONFLICT (conversation_id) DO UPDATE SET last_message_at = EXCLUDED.last_message_at
    WHERE dc.last_message_at < EXCLUDED.last_message_at
      AND dc.first_user_id = EXCLUDED.first_user_id
      AND dc.second_user_id = EXCLUDED.second_user_id
  `;

  const participants = sameParticipants(conversationId, senderId, recipientId);

  const senderRows = await tx.$queryRaw<Array<{ lastReadAt: Date }>>`
    INSERT INTO direct_read_states AS r (user_id, conversation_id, last_read_at)
    SELECT ${senderId}::uuid, ${conversationId}::uuid, ${createdAt}::timestamptz
    WHERE ${participants}
    ON CONFLICT (user_id, conversation_id) DO UPDATE SET
      last_read_at = GREATEST(r.last_read_at, EXCLUDED.last_read_at)
    WHERE r.last_read_at < EXCLUDED.last_read_at
    RETURNING r.last_read_at AS "lastReadAt"
  `;

  const delivered = await tx.$executeRaw`
    INSERT INTO direct_inbox (recipient_id, message_id, conversation_id, sender_id, created_at)
    SELECT ${recipientId}::uuid, ${messageId}::uuid, ${conversationId}::uuid, ${senderId}::uuid,
           ${createdAt}::timestamptz
    WHERE ${participants}
    ON CONFLICT (recipient_id, message_id) DO NOTHING
  `;

  // Lo que le queda sin leer al remitente, para sincronizar sus otras pestañas y
  // dispositivos. La transacción ve sus propias escrituras.
  const advanced = senderRows[0];
  let senderRead: DmCreatedResult['senderRead'] = null;
  if (advanced) {
    const [remaining] = await tx.$queryRaw<UnreadDirectRow[]>`
      ${unreadDirects(senderId, conversationId)}
    `;
    senderRead = { lastReadAt: advanced.lastReadAt, unreadCount: remaining?.unreadCount ?? 0 };
  }

  return {
    changed: conversationChanges + senderRows.length + delivered,
    delivered: delivered > 0,
    senderRead,
  };
};
