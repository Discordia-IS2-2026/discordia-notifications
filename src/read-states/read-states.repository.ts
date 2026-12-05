import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { HISTORY_DEFAULT_TYPES } from './history-query.dto.js';
import type { HistoryCursor, HistoryItemType } from './history-query.dto.js';
import {
  countUnreadOwnershipTransfers,
  ownershipTransferReadStates,
} from './ownership-transfers.js';
import type { OwnershipTransferKind, OwnershipTransferStatus } from './ownership-transfers.js';
import { directReadPoints, unreadDirects } from './unread-directs.js';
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

/**
 * Una mención, un DM recibido o un aviso de transferencia de propiedad, para el
 * centro de notificaciones. Nunca contenido.
 */
export interface HistoryRow {
  type: HistoryItemType;
  createdAt: Date;
  /** created_at con microsegundos, para el cursor (Date solo tiene milisegundos). */
  cursorAt: string;
  /** messageId; en 'ownership', el transferId. */
  messageId: string;
  /**
   * Leído según el punto de lectura del canal o de la conversación; en
   * 'ownership', según ownershipTransferReadStates.
   */
  read: boolean;
  serverId: string | null;
  channelId: string | null;
  authorId: string | null;
  conversationId: string | null;
  senderId: string | null;
  /** Solo 'ownership'. */
  kind: OwnershipTransferKind | null;
  status: OwnershipTransferStatus | null;
  actorId: string | null;
  resolvedAt: Date | null;
}

export interface HistoryPage {
  /** Desde cuándo (ventana de días). */
  since: Date;
  limit: number;
  /** Solo ítems posteriores a este en el orden (después de la página anterior). */
  after: HistoryCursor | null;
  /** Qué ramas consultar. Default: mention y dm (sin 'ownership', el historial de siempre). */
  types?: readonly HistoryItemType[];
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
  /**
   * Menciones y DMs recibidos desde `since`, de lo más nuevo a lo más viejo
   * (createdAt, type, messageId descendentes), como mucho `limit`. Solo canales
   * vivos de servidores con membresía activa y conversaciones de las que es
   * participante.
   */
  listHistory(userId: string, page: HistoryPage): Promise<HistoryRow[]>;
  /** Avisos de transferencia de propiedad sin leer (el punto de la campana). */
  countUnreadOwnershipTransfers(userId: string): Promise<number>;
  /**
   * Marca leídos todos los avisos de transferencia del usuario (read_at = now()).
   * Devuelve los que siguen sin leer (0, salvo uno que entre en el medio).
   */
  ackOwnershipTransfers(userId: string): Promise<number>;
}

const requireRow = <T>(row: T | undefined): T => {
  if (!row) throw new Error('upsert returned no row');
  return row;
};

/**
 * Canales vivos del usuario con su punto de lectura: la base de "sin leer"
 * (unreadChannels) y del historial de menciones (`read`).
 * - punto de lectura (`read_point`) = GREATEST(last_read_at, read_all_at,
 *   joined_at), con cada NULL como -infinity (nunca leyó / nunca marcó todo);
 * - solo membresías abiertas de servidores no borrados ni suspendidos (al
 *   reactivarse vuelven a aparecer con sus señaladores intactos) y canales no
 *   borrados con server_id conocido (el JOIN por server_id descarta los NULL):
 *   la condición de isLiveChannel, más la membresía y la suspensión.
 *
 * Algo del canal (su último mensaje, una mención) está sin leer si es posterior
 * a read_point, y leído si no. Columnas: user_id, server_id, channel_id,
 * last_message_id, last_message_at y read_point.
 */
export const channelReadPoints = (userId: string): Prisma.Sql => Prisma.sql`
  SELECT
    m.user_id,
    c.server_id,
    c.channel_id,
    c.last_message_id,
    c.last_message_at,
    GREATEST(
      COALESCE(r.last_read_at, '-infinity'::timestamptz),
      COALESCE(s.read_all_at, '-infinity'::timestamptz),
      COALESCE(m.joined_at, '-infinity'::timestamptz)
    ) AS read_point
  FROM server_memberships m
  JOIN channels c ON c.server_id = m.server_id
  LEFT JOIN read_states r ON r.user_id = m.user_id AND r.channel_id = c.channel_id
  LEFT JOIN user_settings s ON s.user_id = m.user_id
  WHERE m.user_id = ${userId}::uuid
    AND m.left_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = m.server_id)
    AND NOT EXISTS (
      SELECT 1 FROM server_suspensions ss WHERE ss.server_id = m.server_id AND ss.suspended
    )
    AND c.deleted_at IS NULL
`;

/**
 * Canales sin leer del usuario (opcionalmente uno solo), con su mentionCount.
 * Es la única definición de "sin leer" del servicio, sobre channelReadPoints:
 * el canal está sin leer si last_message_at > read_point (con actividad
 * conocida), y una mención si su created_at > read_point.
 *
 * Una mención sin leer implica canal sin leer (su mensaje es <= last_message_at),
 * así que contarlas solo en estas filas no pierde ninguna. El conteo usa el
 * índice (user_id, channel_id, created_at) de mentions. También la usa el push
 * (mentionCount actual del canal).
 */
export const unreadChannels = (userId: string, channelId?: string): Prisma.Sql => Prisma.sql`
  SELECT
    cp.server_id::text AS "serverId",
    cp.channel_id::text AS "channelId",
    cp.last_message_id::text AS "lastMessageId",
    cp.last_message_at AS "lastMessageAt",
    (
      SELECT count(*)::int FROM mentions mn
      WHERE mn.user_id = cp.user_id
        AND mn.channel_id = cp.channel_id
        AND mn.created_at > cp.read_point
    ) AS "mentionCount"
  FROM (${channelReadPoints(userId)}) cp
  WHERE cp.last_message_id IS NOT NULL
    AND cp.last_message_at IS NOT NULL
    AND cp.last_message_at > cp.read_point
    ${channelId === undefined ? Prisma.empty : Prisma.sql`AND cp.channel_id = ${channelId}::uuid`}
`;

/**
 * SQL directo (como src/projections/projections.ts): Prisma no expresa el
 * GREATEST con -infinity ni el upsert con GREATEST/LEAST. Parámetros con cast
 * explícito porque el driver los envía como texto.
 */
/**
 * Condición de keyset para una rama del historial (todas sus filas son del mismo
 * `type`). El orden es (created_at, type, message_id) descendente, así que
 * "después del cursor" es la tupla menor; con type fijo se reduce a:
 * - type < cursor.type: created_at <= cursor.at;
 * - type = cursor.type: (created_at, message_id) < (cursor.at, cursor.messageId);
 * - type > cursor.type: created_at < cursor.at.
 * Escrito por rama para que cada una recorra su índice (…, created_at DESC,
 * message_id DESC) desde el cursor.
 */
const afterCursor = (
  type: HistoryItemType,
  createdAt: Prisma.Sql,
  messageId: Prisma.Sql,
  after: HistoryCursor | null,
): Prisma.Sql => {
  if (!after) return Prisma.empty;
  const at = Prisma.sql`${after.at}::timestamptz`;
  if (type < after.type) return Prisma.sql`AND ${createdAt} <= ${at}`;
  if (type > after.type) return Prisma.sql`AND ${createdAt} < ${at}`;
  return Prisma.sql`AND (${createdAt}, ${messageId}) < (${at}, ${after.messageId}::uuid)`;
};

const mn = { createdAt: Prisma.raw('mn.created_at'), messageId: Prisma.raw('mn.message_id') };
const dm = { createdAt: Prisma.raw('i.created_at'), messageId: Prisma.raw('i.message_id') };
const ot = { createdAt: Prisma.raw('o.created_at'), messageId: Prisma.raw('o.transfer_id') };

/** Columnas de 'ownership' en las ramas que no las tienen. */
const NO_OWNERSHIP = Prisma.sql`
  NULL::text AS kind, NULL::text AS status, NULL::uuid AS actor_id,
  NULL::timestamptz AS resolved_at
`;

/** Las ramas del historial, cada una con su índice y su propio LIMIT. */
const historyBranches = (
  userId: string,
  { since, limit, after }: HistoryPage,
  types: readonly HistoryItemType[],
): Prisma.Sql[] => {
  const branches: Prisma.Sql[] = [];
  if (types.includes('mention')) {
    branches.push(Prisma.sql`
      SELECT
        'mention'::text AS type, mn.created_at, mn.message_id, mn.created_at <= cp.read_point AS read,
        cp.server_id, cp.channel_id, mn.author_id,
        NULL::uuid AS conversation_id, NULL::uuid AS sender_id,
        ${NO_OWNERSHIP}
      FROM mentions mn
      JOIN (${channelReadPoints(userId)}) cp ON cp.channel_id = mn.channel_id
      WHERE mn.user_id = ${userId}::uuid
        AND mn.created_at >= ${since}::timestamptz
        ${afterCursor('mention', mn.createdAt, mn.messageId, after)}
      ORDER BY mn.created_at DESC, mn.message_id DESC
      LIMIT ${limit}
    `);
  }
  if (types.includes('dm')) {
    branches.push(Prisma.sql`
      SELECT
        'dm'::text AS type, i.created_at, i.message_id, i.created_at <= dp.read_point AS read,
        NULL::uuid AS server_id, NULL::uuid AS channel_id, NULL::uuid AS author_id,
        i.conversation_id, i.sender_id,
        ${NO_OWNERSHIP}
      FROM direct_inbox i
      JOIN (${directReadPoints(userId)}) dp ON dp.conversation_id = i.conversation_id
      WHERE i.recipient_id = ${userId}::uuid
        AND i.created_at >= ${since}::timestamptz
        ${afterCursor('dm', dm.createdAt, dm.messageId, after)}
      ORDER BY i.created_at DESC, i.message_id DESC
      LIMIT ${limit}
    `);
  }
  if (types.includes('ownership')) {
    branches.push(Prisma.sql`
      SELECT
        'ownership'::text AS type, o.created_at, o.transfer_id AS message_id, o.read,
        o.server_id, NULL::uuid AS channel_id, NULL::uuid AS author_id,
        NULL::uuid AS conversation_id, NULL::uuid AS sender_id,
        o.kind, o.status, o.actor_id, o.resolved_at
      FROM (${ownershipTransferReadStates(userId)}) o
      WHERE o.created_at >= ${since}::timestamptz
        ${afterCursor('ownership', ot.createdAt, ot.messageId, after)}
      ORDER BY o.created_at DESC, o.transfer_id DESC
      LIMIT ${limit}
    `);
  }
  return branches;
};

export const createReadStatesRepository = (db: ReadStatesDb): ReadStatesRepository => ({
  /** Ordenados por servidor y por actividad, del más reciente al más viejo. */
  listUnread: (userId) =>
    db.$queryRaw<UnreadChannelRow[]>`
      ${unreadChannels(userId)}
      ORDER BY "serverId", "lastMessageAt" DESC, "channelId"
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
      ORDER BY "lastMessageAt" DESC, "conversationId"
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

  /**
   * Las dos fuentes, cada una con su índice y su propio LIMIT, y después el
   * merge. `read` usa el mismo punto de lectura que los no leídos
   * (channelReadPoints / directReadPoints): leído si created_at <= read_point.
   */
  listHistory: async (userId, page) => {
    const branches = historyBranches(userId, page, page.types ?? HISTORY_DEFAULT_TYPES);
    if (branches.length === 0) return [];
    return db.$queryRaw<HistoryRow[]>`
      SELECT
        h.type,
        h.created_at AS "createdAt",
        to_char(h.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt",
        h.message_id::text AS "messageId",
        h.read,
        h.server_id::text AS "serverId",
        h.channel_id::text AS "channelId",
        h.author_id::text AS "authorId",
        h.conversation_id::text AS "conversationId",
        h.sender_id::text AS "senderId",
        h.kind,
        h.status,
        h.actor_id::text AS "actorId",
        h.resolved_at AS "resolvedAt"
      FROM (
        ${Prisma.join(
          branches.map((branch) => Prisma.sql`(${branch})`),
          ' UNION ALL ',
        )}
      ) h
      ORDER BY h.created_at DESC, h.type DESC, h.message_id DESC
      LIMIT ${page.limit}
    `;
  },

  countUnreadOwnershipTransfers: (userId) => countUnreadOwnershipTransfers(db, userId),

  ackOwnershipTransfers: async (userId) => {
    await db.$executeRaw`
      UPDATE ownership_transfer_notifications
      SET read_at = now()
      WHERE user_id = ${userId}::uuid AND read_at IS NULL
    `;
    return countUnreadOwnershipTransfers(db, userId);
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

export type HistoryItem =
  | {
      id: string;
      type: 'mention';
      createdAt: string;
      read: boolean;
      serverId: string;
      channelId: string;
      messageId: string;
      authorId: string;
    }
  | {
      id: string;
      type: 'dm';
      createdAt: string;
      read: boolean;
      conversationId: string;
      messageId: string;
      senderId: string;
    }
  /** Solo con `types=ownership`. createdAt: pedida ('request') o resuelta (resultado). */
  | {
      id: string;
      type: 'ownership';
      kind: OwnershipTransferKind;
      createdAt: string;
      read: boolean;
      serverId: string;
      transferId: string;
      /** 'request': el dueño que la pidió; resultado: el destinatario. */
      actorId: string;
      status: OwnershipTransferStatus;
      resolvedAt: string | null;
    };

/**
 * Fila de listHistory en la forma de GET /read-states/history. `id` es estable y
 * único entre tipos: un usuario recibe a lo sumo una mención y un DM por mensaje,
 * y un aviso por transferencia.
 */
export const toHistoryItem = (row: HistoryRow): HistoryItem => {
  const common = { createdAt: row.createdAt.toISOString(), read: row.read };
  if (row.type === 'ownership') {
    return {
      id: `ownership:${row.messageId}`,
      type: 'ownership',
      kind: row.kind ?? 'request',
      ...common,
      serverId: row.serverId ?? '',
      transferId: row.messageId,
      actorId: row.actorId ?? '',
      status: row.status ?? 'PENDING',
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
    };
  }
  return row.type === 'mention'
    ? {
        id: `mention:${row.messageId}`,
        type: 'mention',
        ...common,
        serverId: row.serverId ?? '',
        channelId: row.channelId ?? '',
        messageId: row.messageId,
        authorId: row.authorId ?? '',
      }
    : {
        id: `dm:${row.messageId}`,
        type: 'dm',
        ...common,
        conversationId: row.conversationId ?? '',
        messageId: row.messageId,
        senderId: row.senderId ?? '',
      };
};
