import type { PrismaClient } from '../generated/prisma/client.js';
import type { NotificationLevel, NotificationScope, ScopeSetting } from './resolve.js';

/** Lo configurado por un usuario para un canal: su fila de canal y la de su servidor. */
export interface ScopeSettings {
  server: ScopeSetting | null;
  channel: ScopeSetting | null;
}

interface StoredRow {
  userId: string;
  scopeType: NotificationScope;
  level: NotificationLevel | null;
  muted: boolean;
}

/**
 * Preferencias de los miembros activos de un servidor que afectan a un canal (las
 * de servidor y las de ese canal), en una sola consulta, agrupadas por usuario.
 * Solo están los usuarios con alguna configuración: el resto usa el default. La
 * usa la proyección de message.created dentro de su transacción.
 */
export const loadChannelSettings = async (
  db: Pick<PrismaClient, '$queryRaw'>,
  serverId: string,
  channelId: string,
): Promise<Map<string, ScopeSettings>> => {
  const rows = await db.$queryRaw<StoredRow[]>`
    SELECT s.user_id::text AS "userId", s.scope_type AS "scopeType", s.level, s.muted
    FROM notification_settings s
    JOIN server_memberships m
      ON m.user_id = s.user_id AND m.server_id = s.server_id AND m.left_at IS NULL
    WHERE s.server_id = ${serverId}::uuid
      AND (s.scope_type = 'server' OR (s.scope_type = 'channel' AND s.scope_id = ${channelId}::uuid))
  `;
  const settings = new Map<string, ScopeSettings>();
  for (const row of rows) {
    const current = settings.get(row.userId) ?? { server: null, channel: null };
    current[row.scopeType] = { level: row.level, muted: row.muted };
    settings.set(row.userId, current);
  }
  return settings;
};
