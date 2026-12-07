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

export const platformStatusUpdatedSchema = z.object({
  eventId: id,
  type: z.literal('platform.status.updated'),
  payload: z.object({}),
});
export type PlatformStatusUpdatedEvent = z.infer<typeof platformStatusUpdatedSchema>;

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

// changedFields y updatedBy se descartan: el aviso lleva el estado vigente completo.
export const serverUpdatedSchema = serversEnvelope(
  'server.updated',
  z.object({
    serverId: id,
    name: z.string().min(1),
    iconUrl: z.string().min(1).nullable(),
    bannerUrl: z.string().min(1).nullable(),
    updatedAt: timestamp,
  }),
);

export const channelDeletedSchema = serversEnvelope(
  'channel.deleted',
  z.object({ serverId: id, channelId: id, deletedAt: timestamp }),
);

// Avisos a los moderadores (US "Reportar mensaje o usuario"). Solo ids: servers no
// manda ni el motivo ni el texto. reviewerIds los calcula servers con sus roles.
export const reportCreatedSchema = serversEnvelope(
  'report.created',
  z.object({
    reportId: id,
    serverId: id,
    targetType: z.enum(['MESSAGE', 'USER']),
    reviewerIds: z.array(id),
    createdAt: timestamp,
  }),
);

export const reportResolvedSchema = serversEnvelope(
  'report.resolved',
  z.object({
    reportId: id,
    serverId: id,
    status: z.enum(['RESOLVED', 'DISMISSED']),
    resolvedBy: id,
    reviewerIds: z.array(id),
    resolvedAt: timestamp,
  }),
);

// Aislamiento temporal de un miembro (US "Silenciar temporalmente"). Solo avisos:
// `until` se acepta pero se descarta (null = levantado); expired puede llegar viejo
// (el aislamiento se reemplazó por otro más largo), así que no significa "ya no
// está aislado". El cliente vuelve a pedir el estado a servers.
export const memberTimeoutUpdatedSchema = serversEnvelope(
  'member.timeout.updated',
  z.object({ serverId: id, userId: id }),
);

export const memberTimeoutExpiredSchema = serversEnvelope(
  'member.timeout.expired',
  z.object({ serverId: id, userId: id }),
);

// Transferencia de propiedad de un servidor (avisos al destinatario y al dueño).
// Todos traen la transferencia completa para tolerar desorden: una resolución que
// llega antes que su requested igual deja la fila resuelta.
const ownershipTransfer = {
  transferId: id,
  serverId: id,
  fromOwnerId: id,
  toUserId: id,
  requestedAt: timestamp,
};

export const ownershipTransferRequestedSchema = serversEnvelope(
  'ownership.transfer.requested',
  z.object(ownershipTransfer),
);

export const ownershipTransferRejectedSchema = serversEnvelope(
  'ownership.transfer.rejected',
  z.object({ ...ownershipTransfer, resolvedAt: timestamp }),
);

// reason: OWNER (la canceló el dueño), RECIPIENT_LEFT, RECIPIENT_KICKED o
// RECIPIENT_BANNED. Se acepta cualquier texto: un motivo nuevo no debe ir a la DLQ.
export const ownershipTransferCancelledSchema = serversEnvelope(
  'ownership.transfer.cancelled',
  z.object({ ...ownershipTransfer, resolvedAt: timestamp, reason: z.string().min(1) }),
);

// Aceptada: el evento que ya publicaba servers. requestedAt es nuevo y opcional
// (los eventos viejos no lo traen); sin él, la solicitud toma transferredAt.
export const ownershipTransferredSchema = serversEnvelope(
  'ownership.transferred',
  z.object({
    transferId: id,
    serverId: id,
    previousOwnerId: id,
    newOwnerId: id,
    transferredAt: timestamp,
    requestedAt: timestamp.optional(),
  }),
);

// --- discordia-messaging: evento plano, sin envoltura ---

export const messageCreatedSchema = z.object({
  eventId: id,
  type: z.literal('message.created'),
  channelId: id,
  messageId: id,
  authorId: id,
  createdAt: timestamp,
  // Ids ya validados por messaging contra los miembros del servidor. Un messaging
  // sin actualizar no lo manda: default [] (ver docs/contracts/consumed-events.md).
  mentions: z.array(id).default([]),
  // CA3: messaging lo manda cuando @everyone fue aceptado. El fan-out ya usa
  // `mentions` expandido; se declara para documentar el contrato y validar el
  // tipo si viene. Un messaging viejo no lo manda (optional).
  mentionsEveryone: z.boolean().optional(),
  // Messaging lo publica cuando su chequeo de membresía lo devuelve; sigue siendo
  // opcional (un evento sin él se aplica igual, sin atribuir el canal a un servidor).
  serverId: id.nullish(),
  // Solo si el canal es un hilo: el canal del que salió. Le aplica al hilo las
  // preferencias de notificación de ese canal cuando el hilo no tiene las suyas.
  // Un messaging o servers sin actualizar no lo manda: se resuelve como un canal.
  parentChannelId: id.optional(),
});

// message.deleted: mensaje de canal (o hilo) borrado. Solo ids: content viene vacío
// por contrato y, si llegara, el objeto lo descarta, igual que deletedBy y byModerator
// (las menciones se borran igual sea quien sea que lo borró).
export const messageDeletedSchema = z.object({
  eventId: id,
  type: z.literal('message.deleted'),
  channelId: id,
  messageId: id,
  serverId: id.nullish(),
});

// dm.created: mensaje directo nuevo. Sin content por contrato (y si llegara, el
// objeto lo descarta). Nunca se publica con bloqueo ni para reintentos.
// dm.updated, dm.deleted y dm.reaction.* no se consumen: traen el content.
export const dmCreatedSchema = z
  .object({
    eventId: id,
    type: z.literal('dm.created'),
    conversationId: id,
    messageId: id,
    senderId: id,
    recipientId: id,
    createdAt: timestamp,
  })
  .refine((event) => event.senderId.toLowerCase() !== event.recipientId.toLowerCase(), {
    message: 'senderId and recipientId must differ',
    path: ['recipientId'],
  });

// --- discordia-voice: { eventId, type, occurredAt, to, payload: {...} } ---
// Solo se consume call.incoming. Los datos de negocio se leen de `payload`. El nombre y el
// avatar de quien llama (payload.caller) no se declaran: el push no los lleva.
export const callIncomingSchema = z
  .object({
    eventId: id,
    type: z.literal('call.incoming'),
    payload: z.object({
      callId: id,
      conversationId: id,
      callerId: id,
      calleeId: id,
      expiresAt: timestamp,
    }),
  })
  .refine(
    (event) => event.payload.callerId.toLowerCase() !== event.payload.calleeId.toLowerCase(),
    {
      message: 'callerId and calleeId must differ',
      path: ['payload', 'calleeId'],
    },
  );

// --- discordia-users: { eventId, type, occurredAt, payload: {...} } (US Amigos) ---
// Users los publica desde su outbox (ver discordia-users/docs/EVENTOS_RABBITMQ.md).
// Solo ids: nada de nombres ni avatares. Son avisos: el cliente vuelve a pedir
// GET /users/me/friends, así que no importa si llegan fuera de orden.
const usersEnvelope = serversEnvelope;

const differentUsers =
  (a: string, b: string) =>
  (payload: Record<string, unknown>): boolean =>
    String(payload[a]).toLowerCase() !== String(payload[b]).toLowerCase();

export const friendRequestCreatedSchema = usersEnvelope(
  'friend.request.created',
  z
    .object({ requesterId: id, addresseeId: id, createdAt: timestamp })
    .refine(differentUsers('requesterId', 'addresseeId'), {
      message: 'requesterId and addresseeId must differ',
      path: ['addresseeId'],
    }),
);

// requesterId: quien mandó la solicitud. addresseeId: quien la aceptó.
export const friendRequestAcceptedSchema = usersEnvelope(
  'friend.request.accepted',
  z
    .object({ requesterId: id, addresseeId: id, acceptedAt: timestamp })
    .refine(differentUsers('requesterId', 'addresseeId'), {
      message: 'requesterId and addresseeId must differ',
      path: ['addresseeId'],
    }),
);

// userId: quien la borró. reason se acepta para validar el contrato, pero al otro
// usuario no se le reenvía (no se le avisa "te rechazaron").
export const friendRemovedSchema = usersEnvelope(
  'friend.removed',
  z
    .object({
      userId: id,
      otherUserId: id,
      reason: z.enum(['declined', 'cancelled', 'removed']),
      removedAt: timestamp,
    })
    .refine(differentUsers('userId', 'otherUserId'), {
      message: 'userId and otherUserId must differ',
      path: ['otherUserId'],
    }),
);

export type FriendRequestCreatedEvent = z.infer<typeof friendRequestCreatedSchema>;
export type FriendRequestAcceptedEvent = z.infer<typeof friendRequestAcceptedSchema>;
export type FriendRemovedEvent = z.infer<typeof friendRemovedSchema>;

/** Lo que llega por la cola de users: cambios de amistad. */
export type UsersEvent =
  FriendRequestCreatedEvent | FriendRequestAcceptedEvent | FriendRemovedEvent;

export type MembershipAddedEvent = z.infer<typeof membershipAddedSchema>;
export type MembershipRevokedEvent = z.infer<typeof membershipRevokedSchema>;
export type ServerDeletedEvent = z.infer<typeof serverDeletedSchema>;
export type ChannelDeletedEvent = z.infer<typeof channelDeletedSchema>;
export type ServerSuspendedEvent = z.infer<typeof serverSuspendedSchema>;
export type ServerReactivatedEvent = z.infer<typeof serverReactivatedSchema>;
export type ServerUpdatedEvent = z.infer<typeof serverUpdatedSchema>;
export type ReportCreatedEvent = z.infer<typeof reportCreatedSchema>;
export type ReportResolvedEvent = z.infer<typeof reportResolvedSchema>;
export type MemberTimeoutUpdatedEvent = z.infer<typeof memberTimeoutUpdatedSchema>;
export type MemberTimeoutExpiredEvent = z.infer<typeof memberTimeoutExpiredSchema>;
export type OwnershipTransferRequestedEvent = z.infer<typeof ownershipTransferRequestedSchema>;
export type OwnershipTransferRejectedEvent = z.infer<typeof ownershipTransferRejectedSchema>;
export type OwnershipTransferCancelledEvent = z.infer<typeof ownershipTransferCancelledSchema>;
export type OwnershipTransferredEvent = z.infer<typeof ownershipTransferredSchema>;
export type OwnershipTransferEvent =
  | OwnershipTransferRequestedEvent
  | OwnershipTransferRejectedEvent
  | OwnershipTransferCancelledEvent
  | OwnershipTransferredEvent;
export type MessageCreatedEvent = z.infer<typeof messageCreatedSchema>;
export type MessageDeletedEvent = z.infer<typeof messageDeletedSchema>;
export type DmCreatedEvent = z.infer<typeof dmCreatedSchema>;

export type CallIncomingEvent = z.infer<typeof callIncomingSchema>;

/** Lo que llega por la cola de voice: llamadas privadas entrantes. */
export type VoiceEvent = CallIncomingEvent;

/** Lo que llega por la cola de messaging: mensajes de canal (nuevos y borrados) y DMs nuevos. */
export type MessagingEvent = MessageCreatedEvent | MessageDeletedEvent | DmCreatedEvent;

export type ServersEvent =
  | MembershipAddedEvent
  | MembershipRevokedEvent
  | ServerDeletedEvent
  | ChannelDeletedEvent
  | ServerSuspendedEvent
  | ServerReactivatedEvent
  | ServerUpdatedEvent
  | ReportCreatedEvent
  | ReportResolvedEvent
  | MemberTimeoutUpdatedEvent
  | MemberTimeoutExpiredEvent
  | OwnershipTransferEvent;

export type ConsumedEvent = ServersEvent | MessagingEvent | VoiceEvent | UsersEvent;
