import type { PrismaClient } from '../generated/prisma/client.js';
import { unreadChannels } from '../read-states/read-states.repository.js';
import { unreadDirects } from '../read-states/unread-directs.js';
import type { UnreadDirectRow } from '../read-states/unread-directs.js';
import type { PushSubscriptionInput } from './push-subscription.dto.js';

export type PushDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

/** Una suscripción a la que mandarle un push: id para borrarla, el resto para web-push. */
export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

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
  /** push_enabled del usuario; true si nunca lo cambió (sin fila en user_settings). */
  isPushEnabled(userId: string): Promise<boolean>;
  setPushEnabled(userId: string, enabled: boolean): Promise<void>;
  /** Suscripciones a las que mandar: vacío si el usuario tiene el push desactivado. */
  listTargets(userId: string): Promise<PushTarget[]>;
  /** Para un 404/410 del push service: la suscripción ya no existe. */
  deleteTarget(id: string): Promise<void>;
  /** Menciones sin leer del usuario en el canal (0 si el canal no está sin leer). */
  unreadMentions(userId: string, channelId: string): Promise<number>;
  /** DMs sin leer del usuario en la conversación. */
  unreadDirectMessages(userId: string, conversationId: string): Promise<number>;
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
    `;
  },

  deleteSubscription: async (userId, endpoint) => {
    await db.$executeRaw`
      DELETE FROM push_subscriptions
      WHERE endpoint = ${endpoint} AND user_id = ${userId}::uuid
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

  listTargets: (userId) =>
    db.$queryRaw<PushTarget[]>`
      SELECT p.id::text AS id, p.endpoint, p.p256dh, p.auth
      FROM push_subscriptions p
      LEFT JOIN user_settings s ON s.user_id = p.user_id
      WHERE p.user_id = ${userId}::uuid
        AND p.kind = 'web'
        AND COALESCE(s.push_enabled, true)
      ORDER BY p.created_at
    `,

  deleteTarget: async (id) => {
    await db.$executeRaw`DELETE FROM push_subscriptions WHERE id = ${id}::uuid`;
  },

  unreadMentions: async (userId, channelId) => {
    const [row] = await db.$queryRaw<Array<{ mentionCount: number }>>`
      SELECT u."mentionCount" FROM (${unreadChannels(userId, channelId)}) u
    `;
    return row?.mentionCount ?? 0;
  },

  unreadDirectMessages: async (userId, conversationId) => {
    const [row] = await db.$queryRaw<UnreadDirectRow[]>`
      ${unreadDirects(userId, conversationId)}
    `;
    return row?.unreadCount ?? 0;
  },
});
