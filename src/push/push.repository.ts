import type { PrismaClient } from '../generated/prisma/client.js';
import {
  countPendingOwnershipRequests,
  ownershipTransferReadStates,
} from '../read-states/ownership-transfers.js';
import type { OwnershipTransferKind } from '../read-states/ownership-transfers.js';
import { unreadChannels } from '../read-states/read-states.repository.js';
import { unreadDirects } from '../read-states/unread-directs.js';
import type { UnreadDirectRow } from '../read-states/unread-directs.js';
import type { PushDeviceInput, PushPlatform } from './push-device.dto.js';
import type { PushSubscriptionInput } from './push-subscription.dto.js';

export type PushDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

/** Un navegador (Web Push): id para borrarla, el resto para web-push. */
export interface WebPushTarget {
  id: string;
  kind: 'web';
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Un dispositivo mobile (Expo Push): `token` es el ExponentPushToken[...] (columna endpoint). */
export interface ExpoPushTarget {
  id: string;
  kind: 'expo';
  token: string;
  platform: PushPlatform | null;
}

/** Una suscripción a la que mandarle un push. Los CHECK de la tabla garantizan la forma de cada kind. */
export type PushTarget = WebPushTarget | ExpoPushTarget;

export interface PushRepository {
  /**
   * Upsert por endpoint: si el endpoint ya era de otro usuario (otra sesión en
   * el mismo navegador), pasa al usuario actual con las claves nuevas.
   */
  saveSubscription(
    userId: string,
    subscription: PushSubscriptionInput,
    userAgent: string | null,
  ): Promise<void>;
  /** Borra la suscripción solo si es del usuario. Sin error si no existía. */
  deleteSubscription(userId: string, endpoint: string): Promise<void>;
  /**
   * Upsert de un dispositivo mobile por token: si el token ya era de otro usuario
   * (otra sesión en el mismo dispositivo), pasa al usuario actual.
   */
  upsertDevice(userId: string, device: PushDeviceInput, userAgent: string | null): Promise<void>;
  /** Borra el dispositivo solo si es del usuario. Sin error si no existía. */
  deleteDevice(userId: string, token: string): Promise<void>;
  /** push_enabled del usuario; true si nunca lo cambió (sin fila en user_settings). */
  isPushEnabled(userId: string): Promise<boolean>;
  setPushEnabled(userId: string, enabled: boolean): Promise<void>;
  /** Suscripciones a las que mandar: vacío si el usuario tiene el push desactivado. */
  listTargets(userId: string): Promise<PushTarget[]>;
  /** Para un 404/410 (Web Push) o un DeviceNotRegistered (Expo): la suscripción ya no existe. */
  deleteTarget(id: string): Promise<void>;
  /** Menciones sin leer del usuario en el canal (0 si el canal no está sin leer). */
  unreadMentions(userId: string, channelId: string): Promise<number>;
  /** DMs sin leer del usuario en la conversación. */
  unreadDirectMessages(userId: string, conversationId: string): Promise<number>;
  /** Si el canal sigue sin leer para el usuario (push de 'message', nivel 'all'). */
  channelUnread(userId: string, channelId: string): Promise<boolean>;
  /**
   * Push de una transferencia de propiedad: 0 si ya no hay nada que avisar (la
   * solicitud ya no está pendiente, el resultado ya se leyó o el servidor está
   * borrado o suspendido). Si no, 'request': solicitudes entrantes pendientes;
   * 'accepted' | 'rejected': 1.
   */
  ownershipTransferCount(
    userId: string,
    transferId: string,
    kind: OwnershipTransferKind,
  ): Promise<number>;
}

// Recorte del User-Agent guardado: solo sirve para que el usuario reconozca el dispositivo.
const MAX_USER_AGENT_LENGTH = 512;

/** SQL directo, con el mismo estilo (y casts explícitos) que read-states.repository.ts. */
export const createPushRepository = (db: PushDb): PushRepository => ({
  saveSubscription: async (userId, { endpoint, p256dh, auth }, userAgent) => {
    const agent = userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null;
    await db.$executeRaw`
      INSERT INTO push_subscriptions (user_id, kind, endpoint, p256dh, auth, user_agent)
      VALUES (${userId}::uuid, 'web', ${endpoint}, ${p256dh}, ${auth}, ${agent})
      ON CONFLICT (endpoint) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        updated_at = now()
      WHERE push_subscriptions.kind = 'web'
    `;
  },

  // Cada API solo toca su kind: /push/subscriptions nunca borra un dispositivo mobile
  // (ni /push/devices una suscripción web), aunque reciba su valor.
  deleteSubscription: async (userId, endpoint) => {
    await db.$executeRaw`
      DELETE FROM push_subscriptions
      WHERE endpoint = ${endpoint} AND user_id = ${userId}::uuid AND kind = 'web'
    `;
  },

  // El WHERE del DO UPDATE: un token nunca pisa una suscripción web (no comparten
  // formato, pero se defiende igual).
  upsertDevice: async (userId, { token, platform }, userAgent) => {
    const agent = userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null;
    await db.$executeRaw`
      INSERT INTO push_subscriptions (user_id, kind, endpoint, platform, user_agent)
      VALUES (${userId}::uuid, 'expo', ${token}, ${platform}, ${agent})
      ON CONFLICT (endpoint) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        platform = EXCLUDED.platform,
        user_agent = EXCLUDED.user_agent,
        updated_at = now()
      WHERE push_subscriptions.kind = 'expo'
    `;
  },

  deleteDevice: async (userId, token) => {
    await db.$executeRaw`
      DELETE FROM push_subscriptions
      WHERE endpoint = ${token} AND user_id = ${userId}::uuid AND kind = 'expo'
    `;
  },

  isPushEnabled: async (userId) => {
    const [row] = await db.$queryRaw<Array<{ enabled: boolean }>>`
      SELECT push_enabled AS enabled FROM user_settings WHERE user_id = ${userId}::uuid
    `;
    return row?.enabled ?? true;
  },

  setPushEnabled: async (userId, enabled) => {
    await db.$executeRaw`
      INSERT INTO user_settings (user_id, push_enabled)
      VALUES (${userId}::uuid, ${enabled})
      ON CONFLICT (user_id) DO UPDATE SET push_enabled = EXCLUDED.push_enabled
    `;
  },

  // Navegadores y dispositivos mobile, con la forma de cada kind (los CHECK de la
  // tabla garantizan las claves de los web).
  listTargets: async (userId) => {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        kind: PushTarget['kind'];
        endpoint: string;
        p256dh: string | null;
        auth: string | null;
        platform: PushPlatform | null;
      }>
    >`
      SELECT p.id::text AS id, p.kind, p.endpoint, p.p256dh, p.auth, p.platform
      FROM push_subscriptions p
      LEFT JOIN user_settings s ON s.user_id = p.user_id
      WHERE p.user_id = ${userId}::uuid
        AND p.kind IN ('web', 'expo')
        AND COALESCE(s.push_enabled, true)
      ORDER BY p.created_at
    `;
    return rows.map((row): PushTarget =>
      row.kind === 'expo'
        ? { id: row.id, kind: 'expo', token: row.endpoint, platform: row.platform }
        : {
            id: row.id,
            kind: 'web',
            endpoint: row.endpoint,
            p256dh: row.p256dh ?? '',
            auth: row.auth ?? '',
          },
    );
  },

  deleteTarget: async (id) => {
    await db.$executeRaw`DELETE FROM push_subscriptions WHERE id = ${id}::uuid`;
  },

  unreadMentions: async (userId, channelId) => {
    const [row] = await db.$queryRaw<Array<{ mentionCount: number }>>`
      SELECT u."mentionCount" FROM (${unreadChannels(userId, channelId)}) u
    `;
    return row?.mentionCount ?? 0;
  },

  channelUnread: async (userId, channelId) => {
    const rows = await db.$queryRaw<Array<{ channelId: string }>>`
      SELECT u."channelId" FROM (${unreadChannels(userId, channelId)}) u
    `;
    return rows.length > 0;
  },

  ownershipTransferCount: async (userId, transferId, kind) => {
    const [row] = await db.$queryRaw<Array<{ kind: string; status: string; read: boolean }>>`
      SELECT o.kind, o.status, o.read
      FROM (${ownershipTransferReadStates(userId)}) o
      WHERE o.transfer_id = ${transferId}::uuid
    `;
    if (!row || row.kind !== kind) return 0;
    if (kind === 'request') {
      return row.status === 'PENDING' ? countPendingOwnershipRequests(db, userId) : 0;
    }
    return row.read ? 0 : 1;
  },

  unreadDirectMessages: async (userId, conversationId) => {
    const [row] = await db.$queryRaw<UnreadDirectRow[]>`
      ${unreadDirects(userId, conversationId)}
    `;
    return row?.unreadCount ?? 0;
  },
});
