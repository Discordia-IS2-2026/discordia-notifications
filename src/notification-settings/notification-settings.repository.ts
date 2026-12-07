import type { PrismaClient } from '../generated/prisma/client.js';
import type { NotificationLevel, NotificationScope, ScopeSetting } from './resolve.js';

export type NotificationSettingsDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

/** Una preferencia guardada (o, al borrarse, cómo quedó: level null y muted false). */
export interface NotificationSettingRow {
  scopeType: NotificationScope;
  scopeId: string;
  serverId: string;
  level: NotificationLevel | null;
  muted: boolean;
}

export interface Scope {
  type: NotificationScope;
  /** serverId o channelId. */
  id: string;
  serverId: string;
}

/**
 * Lo configurado por un usuario para un canal: su fila de canal, la de su servidor
 * y, si el canal es un hilo, la de su canal padre.
 */
export interface ScopeSettings {
  server: ScopeSetting | null;
  channel: ScopeSetting | null;
  parent: ScopeSetting | null;
}

/** Qué se sabe del canal en la proyección: null si nunca llegó un evento suyo. */
export interface KnownChannel {
  serverId: string | null;
  deleted: boolean;
}

export interface NotificationSettingsRepository {
  /** Todas las preferencias del usuario. */
  list(userId: string): Promise<NotificationSettingRow[]>;
  /**
   * Guarda la preferencia (upsert). Si queda "sin configurar" (level null y no
   * silenciada), borra la fila. Devuelve cómo quedó.
   */
  save(userId: string, scope: Scope, setting: ScopeSetting): Promise<NotificationSettingRow>;
  /** Vuelve a heredar: borra la fila si existía. Devuelve su serverId (null si no había). */
  remove(userId: string, scopeType: NotificationScope, scopeId: string): Promise<string | null>;
  /** Membresía abierta en un servidor no borrado ni suspendido (los mismos filtros que read-states). */
  isActiveMember(userId: string, serverId: string): Promise<boolean>;
  knownChannel(channelId: string): Promise<KnownChannel | null>;
  /** Las filas del usuario para el servidor y, si se pasan, el canal y su canal padre. */
  find(
    userId: string,
    serverId: string,
    channelId?: string,
    parentChannelId?: string,
  ): Promise<ScopeSettings>;
}

interface StoredRow {
  userId: string;
  scopeType: NotificationScope;
  scopeId: string;
  level: NotificationLevel | null;
  muted: boolean;
}

const emptySettings = (): ScopeSettings => ({ server: null, channel: null, parent: null });

/** A qué parte de ScopeSettings va una fila: la del padre solo si es la de ese id. */
const slotOf = (
  row: StoredRow,
  channelId: string | undefined,
  parentChannelId: string | undefined,
): keyof ScopeSettings => {
  if (row.scopeType === 'server') return 'server';
  const scopeId = row.scopeId?.toLowerCase();
  const parent = parentChannelId?.toLowerCase();
  return parent && scopeId === parent && scopeId !== channelId?.toLowerCase()
    ? 'parent'
    : 'channel';
};

/**
 * Preferencias de los miembros activos de un servidor que afectan a un canal (las
 * de servidor, las de ese canal y, si es un hilo, las de su canal padre), en una
 * sola consulta, agrupadas por usuario. Solo están los usuarios con alguna
 * configuración: el resto usa el default. La usa la proyección de message.created
 * dentro de su transacción.
 */
export const loadChannelSettings = async (
  db: Pick<PrismaClient, '$queryRaw'>,
  serverId: string,
  channelId: string,
  parentChannelId?: string,
): Promise<Map<string, ScopeSettings>> => {
  const rows = await db.$queryRaw<StoredRow[]>`
    SELECT s.user_id::text AS "userId", s.scope_type AS "scopeType", s.scope_id::text AS "scopeId",
           s.level, s.muted
    FROM notification_settings s
    JOIN server_memberships m
      ON m.user_id = s.user_id AND m.server_id = s.server_id AND m.left_at IS NULL
    WHERE s.server_id = ${serverId}::uuid
      AND (s.scope_type = 'server'
           OR (s.scope_type = 'channel'
               AND s.scope_id IN (${channelId}::uuid, ${parentChannelId ?? null}::uuid)))
  `;
  const settings = new Map<string, ScopeSettings>();
  for (const row of rows) {
    const current = settings.get(row.userId) ?? emptySettings();
    current[slotOf(row, channelId, parentChannelId)] = { level: row.level, muted: row.muted };
    settings.set(row.userId, current);
  }
  return settings;
};

const isEmpty = ({ level, muted }: ScopeSetting) => level === null && !muted;

export const createNotificationSettingsRepository = (
  db: NotificationSettingsDb,
): NotificationSettingsRepository => ({
  list: (userId) =>
    db.$queryRaw<NotificationSettingRow[]>`
      SELECT scope_type AS "scopeType", scope_id::text AS "scopeId", server_id::text AS "serverId",
             level, muted
      FROM notification_settings
      WHERE user_id = ${userId}::uuid
      ORDER BY server_id, scope_type DESC, scope_id
    `,

  save: async (userId, scope, setting) => {
    if (isEmpty(setting)) {
      await db.$executeRaw`
        DELETE FROM notification_settings
        WHERE user_id = ${userId}::uuid AND scope_type = ${scope.type} AND scope_id = ${scope.id}::uuid
      `;
    } else {
      await db.$executeRaw`
        INSERT INTO notification_settings (user_id, scope_type, scope_id, server_id, level, muted)
        VALUES (${userId}::uuid, ${scope.type}, ${scope.id}::uuid, ${scope.serverId}::uuid,
                ${setting.level}, ${setting.muted})
        ON CONFLICT (user_id, scope_type, scope_id) DO UPDATE SET
          server_id = EXCLUDED.server_id,
          level = EXCLUDED.level,
          muted = EXCLUDED.muted,
          updated_at = now()
      `;
    }
    return {
      scopeType: scope.type,
      scopeId: scope.id.toLowerCase(),
      serverId: scope.serverId.toLowerCase(),
      level: setting.level,
      muted: setting.muted,
    };
  },

  remove: async (userId, scopeType, scopeId) => {
    const [row] = await db.$queryRaw<Array<{ serverId: string }>>`
      DELETE FROM notification_settings
      WHERE user_id = ${userId}::uuid AND scope_type = ${scopeType} AND scope_id = ${scopeId}::uuid
      RETURNING server_id::text AS "serverId"
    `;
    return row?.serverId ?? null;
  },

  isActiveMember: async (userId, serverId) => {
    const [row] = await db.$queryRaw<Array<{ active: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM server_memberships m
        WHERE m.user_id = ${userId}::uuid AND m.server_id = ${serverId}::uuid
          AND m.left_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = m.server_id)
          AND NOT EXISTS (
            SELECT 1 FROM server_suspensions ss WHERE ss.server_id = m.server_id AND ss.suspended
          )
      ) AS active
    `;
    return row?.active ?? false;
  },

  knownChannel: async (channelId) => {
    const [row] = await db.$queryRaw<Array<{ serverId: string | null; deleted: boolean }>>`
      SELECT server_id::text AS "serverId", deleted_at IS NOT NULL AS deleted
      FROM channels WHERE channel_id = ${channelId}::uuid
    `;
    return row ?? null;
  },

  find: async (userId, serverId, channelId, parentChannelId) => {
    const rows = await db.$queryRaw<StoredRow[]>`
      SELECT user_id::text AS "userId", scope_type AS "scopeType", scope_id::text AS "scopeId",
             level, muted
      FROM notification_settings
      WHERE user_id = ${userId}::uuid AND server_id = ${serverId}::uuid
        AND (scope_type = 'server'
             OR (scope_type = 'channel'
                 AND scope_id IN (${channelId ?? null}::uuid, ${parentChannelId ?? null}::uuid)))
    `;
    const settings = emptySettings();
    for (const row of rows) {
      settings[slotOf(row, channelId, parentChannelId)] = { level: row.level, muted: row.muted };
    }
    return settings;
  },
});
