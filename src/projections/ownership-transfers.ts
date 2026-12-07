import type {
  OwnershipTransferCancelledEvent,
  OwnershipTransferRejectedEvent,
  OwnershipTransferRequestedEvent,
  OwnershipTransferredEvent,
} from '../events/schemas.js';
import { countUnreadOwnershipTransfers } from '../read-states/ownership-transfers.js';
import type { OwnershipTransferStatus } from '../read-states/ownership-transfers.js';
import { lockServer } from './projections.js';
import type { Tx } from './projections.js';

/**
 * Transferencias de propiedad (tabla ownership_transfer_notifications). No pasan
 * por las preferencias de notificación (ni silenciado ni niveles): el push solo
 * respeta push_enabled, como todos (listTargets).
 *
 * Tolera desorden: cada evento trae la transferencia completa, una resolución sin
 * su requested deja la solicitud ya resuelta y un requested tardío no la reabre
 * (ON CONFLICT DO NOTHING). Nada se escribe en un servidor borrado.
 */

/** ownership.transferred más viejo que esto no hace nada (backlog del outbox de servers). */
export const OWNERSHIP_TRANSFERRED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface OwnershipTransferFacts {
  transferId: string;
  serverId: string;
  fromOwnerId: string;
  toUserId: string;
  requestedAt: Date;
}

export interface OwnershipTransferApplied {
  /** Filas cambiadas: 0 = tardío, repetido, servidor borrado o demasiado viejo. */
  changed: number;
  /** Estado de la transferencia que quedó en la solicitud. */
  status: OwnershipTransferStatus;
  /** Los dos usuarios con sus avisos sin leer después del cambio (vacío si no cambió nada). */
  unread: Array<{ userId: string; unreadCount: number }>;
  /** Se guardó la solicitud nueva (pendiente): push al destinatario. */
  requested: boolean;
  /** Se guardó el aviso del resultado al dueño: push al dueño. */
  result: 'accepted' | 'rejected' | null;
}

const isDeletedServer = async (tx: Tx, serverId: string): Promise<boolean> => {
  const rows = await tx.$queryRaw<Array<{ found: number }>>`
    SELECT 1 AS found FROM deleted_servers WHERE server_id = ${serverId}::uuid
  `;
  return rows.length > 0;
};

const unreadOf = async (tx: Tx, userIds: readonly string[]) =>
  Promise.all(
    userIds.map(async (userId) => ({
      userId,
      unreadCount: await countUnreadOwnershipTransfers(tx, userId),
    })),
  );

const finish = async (
  tx: Tx,
  facts: OwnershipTransferFacts,
  changed: number,
  status: OwnershipTransferStatus,
  extra: Pick<OwnershipTransferApplied, 'requested' | 'result'>,
): Promise<OwnershipTransferApplied> => ({
  changed,
  status,
  unread: changed > 0 ? await unreadOf(tx, [facts.toUserId, facts.fromOwnerId]) : [],
  ...extra,
});

const nothing = (status: OwnershipTransferStatus): OwnershipTransferApplied => ({
  changed: 0,
  status,
  unread: [],
  requested: false,
  result: null,
});

/** Solicitud nueva para el destinatario. Si ya existía (aunque resuelta), no cambia nada. */
export const applyOwnershipTransferRequested = async (
  tx: Tx,
  { payload }: OwnershipTransferRequestedEvent,
): Promise<OwnershipTransferApplied> => {
  const { transferId, serverId, fromOwnerId, toUserId, requestedAt } = payload;
  await lockServer(tx, serverId);
  if (await isDeletedServer(tx, serverId)) return nothing('PENDING');
  const inserted = await tx.$executeRaw`
    INSERT INTO ownership_transfer_notifications
      (user_id, transfer_id, server_id, kind, actor_id, status, created_at)
    VALUES (
      ${toUserId}::uuid, ${transferId}::uuid, ${serverId}::uuid, 'request',
      ${fromOwnerId}::uuid, 'PENDING', ${requestedAt}::timestamptz
    )
    ON CONFLICT (user_id, transfer_id) DO NOTHING
  `;
  return finish(tx, payload, inserted, 'PENDING', { requested: inserted > 0, result: null });
};

/**
 * Resuelve la solicitud del destinatario (la crea ya resuelta si su requested no
 * llegó) y, si fue aceptada o rechazada, guarda el aviso del resultado al dueño.
 * Una solicitud ya resuelta no cambia: la primera resolución es la que vale.
 */
export const applyOwnershipTransferResolved = async (
  tx: Tx,
  facts: OwnershipTransferFacts,
  status: Exclude<OwnershipTransferStatus, 'PENDING'>,
  resolvedAt: Date,
): Promise<OwnershipTransferApplied> => {
  const { transferId, serverId, fromOwnerId, toUserId, requestedAt } = facts;
  await lockServer(tx, serverId);
  if (await isDeletedServer(tx, serverId)) return nothing(status);
  const resolved = await tx.$executeRaw`
    INSERT INTO ownership_transfer_notifications AS o
      (user_id, transfer_id, server_id, kind, actor_id, status, created_at, resolved_at)
    VALUES (
      ${toUserId}::uuid, ${transferId}::uuid, ${serverId}::uuid, 'request',
      ${fromOwnerId}::uuid, ${status}, ${requestedAt}::timestamptz, ${resolvedAt}::timestamptz
    )
    ON CONFLICT (user_id, transfer_id) DO UPDATE SET
      status = EXCLUDED.status,
      resolved_at = EXCLUDED.resolved_at
    WHERE o.kind = 'request' AND o.status = 'PENDING'
  `;
  const kind = status === 'ACCEPTED' ? 'accepted' : status === 'REJECTED' ? 'rejected' : null;
  // Solo si esta resolución fue la que valió: una aceptación tardía después de una
  // cancelación no le avisa al dueño algo que no pasó.
  const notified =
    kind && resolved > 0
      ? await tx.$executeRaw`
          INSERT INTO ownership_transfer_notifications
            (user_id, transfer_id, server_id, kind, actor_id, status, created_at, resolved_at)
          VALUES (
            ${fromOwnerId}::uuid, ${transferId}::uuid, ${serverId}::uuid, ${kind},
            ${toUserId}::uuid, ${status}, ${resolvedAt}::timestamptz, ${resolvedAt}::timestamptz
          )
          ON CONFLICT (user_id, transfer_id) DO NOTHING
        `
      : 0;
  return finish(tx, facts, resolved + notified, status, {
    requested: false,
    result: notified > 0 ? kind : null,
  });
};

export const applyOwnershipTransferRejected = (
  tx: Tx,
  { payload }: OwnershipTransferRejectedEvent,
): Promise<OwnershipTransferApplied> =>
  applyOwnershipTransferResolved(tx, payload, 'REJECTED', payload.resolvedAt);

/** Sin aviso al dueño ni al destinatario: solo deja la solicitud resuelta. */
export const applyOwnershipTransferCancelled = (
  tx: Tx,
  { payload }: OwnershipTransferCancelledEvent,
): Promise<OwnershipTransferApplied> =>
  applyOwnershipTransferResolved(tx, payload, 'CANCELLED', payload.resolvedAt);

/**
 * Aceptada. Un evento de más de 24 h (`now` - transferredAt) no hace nada: es
 * el backlog que servers acumuló mientras nadie consumía este evento, y avisar
 * hoy de algo de hace días solo confunde.
 */
export const applyOwnershipTransferred = async (
  tx: Tx,
  { payload }: OwnershipTransferredEvent,
  now: Date = new Date(),
): Promise<OwnershipTransferApplied> => {
  const { transferId, serverId, previousOwnerId, newOwnerId, transferredAt } = payload;
  if (now.getTime() - transferredAt.getTime() > OWNERSHIP_TRANSFERRED_MAX_AGE_MS) {
    return nothing('ACCEPTED');
  }
  return applyOwnershipTransferResolved(
    tx,
    {
      transferId,
      serverId,
      fromOwnerId: previousOwnerId,
      toUserId: newOwnerId,
      requestedAt: payload.requestedAt ?? transferredAt,
    },
    'ACCEPTED',
    transferredAt,
  );
};

export interface CancelledOnServerDeleted {
  transferId: string;
  serverId: string;
  /** Destinatario y dueño: a los dos se les avisa por socket. */
  userIds: [string, string];
}

/**
 * server.deleted: las solicitudes pendientes del servidor quedan canceladas (sin
 * aviso). Se llama con el lock del servidor ya tomado (applyServerDeleted).
 */
export const cancelOwnershipTransfersOfServer = async (
  tx: Tx,
  serverId: string,
  deletedAt: Date,
): Promise<CancelledOnServerDeleted[]> => {
  const rows = await tx.$queryRaw<Array<{ transferId: string; userId: string; actorId: string }>>`
    UPDATE ownership_transfer_notifications
    SET status = 'CANCELLED', resolved_at = ${deletedAt}::timestamptz
    WHERE server_id = ${serverId}::uuid AND kind = 'request' AND status = 'PENDING'
    RETURNING transfer_id::text AS "transferId", user_id::text AS "userId",
      actor_id::text AS "actorId"
  `;
  return rows.map(({ transferId, userId, actorId }) => ({
    transferId,
    serverId,
    userIds: [userId, actorId],
  }));
};
