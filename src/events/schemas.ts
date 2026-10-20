import { z } from 'zod';

// Contratos de los eventos consumidos: ver docs/contracts/consumed-events.md.
//
// Los objetos de zod descartan los campos que no declaran: lo que no se lista
// acá (por ejemplo `content` de message.created) nunca sale del parseo.
//
// Los ids se validan como GUID (8-4-4-4-12 hex, lo mismo que acepta el tipo
// uuid de PostgreSQL) y no como UUID RFC estricto: messageId es un timeuuid de
// Cassandra y los ids de servers los genera Prisma/randomUUID.
const id = z.guid();
// ISO 8601 con zona (Z u offset), como lo emiten Date#toISOString() en ambos servicios.
const timestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

// --- discordia-servers: { ...payload, eventId, type, occurredAt, payload: {...} } ---
// Los datos de negocio se leen SIEMPRE de `payload`; eventId y type, de la raíz.

const serversEnvelope = <Type extends string, Payload extends z.ZodType>(
  type: Type,
  payload: Payload,
) =>
  z.object({
    eventId: id,
    type: z.literal(type),
    payload,
  });

export const membershipAddedSchema = serversEnvelope(
  'membership.added',
  z.object({ serverId: id, userId: id, joinedAt: timestamp }),
);

export const membershipRevokedSchema = serversEnvelope(
  'membership.revoked',
  z.object({ serverId: id, userId: id, revokedAt: timestamp, reason: z.string().optional() }),
);

export const serverDeletedSchema = serversEnvelope(
  'server.deleted',
  z.object({ serverId: id, deletedAt: timestamp }),
);

export const serverSuspendedSchema = serversEnvelope(
  'server.suspended',
  z.object({ serverId: id, suspendedAt: timestamp }),
);

export const serverReactivatedSchema = serversEnvelope(
  'server.reactivated',
  z.object({ serverId: id, reactivatedAt: timestamp }),
);

export const channelDeletedSchema = serversEnvelope(
  'channel.deleted',
  z.object({ serverId: id, channelId: id, deletedAt: timestamp }),
);

// --- discordia-messaging: evento plano, sin envoltura ---

export const messageCreatedSchema = z.object({
  eventId: id,
  type: z.literal('message.created'),
  channelId: id,
  messageId: id,
  authorId: id,
  createdAt: timestamp,
  // Todavía no lo publica messaging; cuando llegue, se usa.
  serverId: id.nullish(),
});

export type MembershipAddedEvent = z.infer<typeof membershipAddedSchema>;
export type MembershipRevokedEvent = z.infer<typeof membershipRevokedSchema>;
export type ServerDeletedEvent = z.infer<typeof serverDeletedSchema>;
export type ChannelDeletedEvent = z.infer<typeof channelDeletedSchema>;
export type ServerSuspendedEvent = z.infer<typeof serverSuspendedSchema>;
export type ServerReactivatedEvent = z.infer<typeof serverReactivatedSchema>;
export type MessageCreatedEvent = z.infer<typeof messageCreatedSchema>;

export type ServersEvent =
  | MembershipAddedEvent
  | MembershipRevokedEvent
  | ServerDeletedEvent
  | ChannelDeletedEvent
  | ServerSuspendedEvent
  | ServerReactivatedEvent;

export type ConsumedEvent = ServersEvent | MessageCreatedEvent;
