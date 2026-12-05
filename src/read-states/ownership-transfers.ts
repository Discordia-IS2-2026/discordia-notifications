import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';

/** Qué le avisa la fila al usuario: una solicitud a él o el resultado de la suya. */
export type OwnershipTransferKind = 'request' | 'accepted' | 'rejected';

export type OwnershipTransferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED';

type Db = Pick<PrismaClient, '$queryRaw'>;

/**
 * Avisos de transferencia de propiedad del usuario con su estado de lectura: la
 * base del punto de la campana (unreadOwnershipTransfers) y de los ítems
 * 'ownership' del historial. Es la única definición de "leído" de estos avisos:
 * - leído si read_at no es NULL (POST /read-states/ownership-transfers/ack), si
 *   created_at <= read_all_at (ack-all) o si es una solicitud que ya se resolvió
 *   (aceptada, rechazada o cancelada: ya no pide nada);
 * - solo servidores vivos: ni borrados ni suspendidos (al reactivarse vuelven a
 *   aparecer), como las menciones.
 *
 * No suman al contador de menciones. Columnas: las de la tabla y `read`.
 */
export const ownershipTransferReadStates = (userId: string): Prisma.Sql => Prisma.sql`
  SELECT
    o.user_id,
    o.transfer_id,
    o.server_id,
    o.kind,
    o.actor_id,
    o.status,
    o.created_at,
    o.resolved_at,
    (
      o.read_at IS NOT NULL
      OR o.created_at <= COALESCE(s.read_all_at, '-infinity'::timestamptz)
      OR (o.kind = 'request' AND o.status <> 'PENDING')
    ) AS read
  FROM ownership_transfer_notifications o
  LEFT JOIN user_settings s ON s.user_id = o.user_id
  WHERE o.user_id = ${userId}::uuid
    AND NOT EXISTS (SELECT 1 FROM deleted_servers d WHERE d.server_id = o.server_id)
    AND NOT EXISTS (
      SELECT 1 FROM server_suspensions ss WHERE ss.server_id = o.server_id AND ss.suspended
    )
`;

/** Avisos de transferencia sin leer del usuario (el punto de la campana). */
export const countUnreadOwnershipTransfers = async (db: Db, userId: string): Promise<number> => {
  const [row] = await db.$queryRaw<Array<{ unreadCount: number }>>`
    SELECT count(*)::int AS "unreadCount"
    FROM (${ownershipTransferReadStates(userId)}) o
    WHERE NOT o.read
  `;
  return row?.unreadCount ?? 0;
};

/**
 * Solicitudes ENTRANTES pendientes del usuario en servidores vivos (sin los
 * suspendidos): el conteo del push de una solicitud. No mira la lectura: una
 * solicitud pendiente sigue pidiendo algo aunque se haya visto.
 */
export const countPendingOwnershipRequests = async (db: Db, userId: string): Promise<number> => {
  const [row] = await db.$queryRaw<Array<{ pendingCount: number }>>`
    SELECT count(*)::int AS "pendingCount"
    FROM (${ownershipTransferReadStates(userId)}) o
    WHERE o.kind = 'request' AND o.status = 'PENDING'
  `;
  return row?.pendingCount ?? 0;
};
