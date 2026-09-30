import type { PrismaClient } from '../generated/prisma/client.js';
import type { MessageCreatedEvent, ServersEvent } from '../events/schemas.js';
import {
  applyChannelDeleted,
  applyMembershipAdded,
  applyMembershipRevoked,
  applyMessageCreated,
  applyServerDeleted,
} from '../projections/projections.js';
import type { Tx } from '../projections/projections.js';

/**
 * - applied: el evento cambió al menos una fila.
 * - ignored: se registró como procesado pero no cambió nada (llegó tarde o ya estaba aplicado).
 * - duplicate: su eventId ya estaba en processed_events; no se tocó nada.
 */
export type ProcessOutcome = 'applied' | 'ignored' | 'duplicate';

export type EventProcessor<E> = (event: E) => Promise<ProcessOutcome>;

export type Projection<E> = (tx: Tx, event: E) => Promise<number>;

export type TransactionalDb = Pick<PrismaClient, '$transaction'>;

/**
 * Registra el eventId y aplica el evento en UNA transacción: o quedan las dos
 * cosas o ninguna. Un reintento después de un fallo vuelve a empezar de cero, y
 * una reentrega después del commit se detecta como duplicada.
 */
export const createEventProcessor =
  <E extends { eventId: string }>(db: TransactionalDb, project: Projection<E>): EventProcessor<E> =>
  (event) =>
    db.$transaction(async (tx) => {
      const claimed = await tx.$executeRaw`
        INSERT INTO processed_events (event_id) VALUES (${event.eventId}::uuid)
        ON CONFLICT (event_id) DO NOTHING
      `;
      if (claimed === 0) return 'duplicate';
      return (await project(tx, event)) > 0 ? 'applied' : 'ignored';
    });

export const projectServersEvent: Projection<ServersEvent> = (tx, event) => {
  switch (event.type) {
    case 'membership.added':
      return applyMembershipAdded(tx, event);
    case 'membership.revoked':
      return applyMembershipRevoked(tx, event);
    case 'server.deleted':
      return applyServerDeleted(tx, event);
    case 'channel.deleted':
      return applyChannelDeleted(tx, event);
  }
};

export const projectMessagingEvent: Projection<MessageCreatedEvent> = applyMessageCreated;
