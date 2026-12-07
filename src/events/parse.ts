import type { z } from 'zod';

import {
  callIncomingSchema,
  channelDeletedSchema,
  platformStatusUpdatedSchema,
  dmCreatedSchema,
  friendRemovedSchema,
  friendRequestAcceptedSchema,
  friendRequestCreatedSchema,
  membershipAddedSchema,
  membershipRevokedSchema,
  messageCreatedSchema,
  messageDeletedSchema,
  ownershipTransferCancelledSchema,
  ownershipTransferRejectedSchema,
  ownershipTransferRequestedSchema,
  ownershipTransferredSchema,
  reportCreatedSchema,
  reportResolvedSchema,
  memberTimeoutUpdatedSchema,
  memberTimeoutExpiredSchema,
  serverDeletedSchema,
  serverReactivatedSchema,
  serverSuspendedSchema,
  serverUpdatedSchema,
} from './schemas.js';

import type { MessagingEvent, ServersEvent, UsersEvent, VoiceEvent } from './schemas.js';
import type { PlatformStatusUpdatedEvent } from './schemas.js';

export type ParseResult<E> =
  | { ok: true; event: E }
  | {
      ok: false;
      /** Motivo apto para logs: rutas y códigos de zod, nunca valores del mensaje. */
      reason: string;
      /** eventId de la raíz si se pudo leer, para correlacionar el rechazo. */
      eventId?: string;
    };

export type EventParser<E> = (routingKey: string, content: Buffer) => ParseResult<E>;

const describeIssues = (error: z.ZodError): string =>
  error.issues
    .map((issue) => `${issue.path.length ? issue.path.join('.') : '(root)'}: ${issue.code}`)
    .join('; ');

const rootEventId = (body: unknown): string | undefined =>
  typeof body === 'object' &&
  body !== null &&
  typeof (body as Record<string, unknown>).eventId === 'string'
    ? ((body as Record<string, unknown>).eventId as string)
    : undefined;

/**
 * El routing key de la entrega elige el schema (es lo que efectivamente enrutó
 * el mensaje a la cola, mismo criterio que discordia-messaging), y el schema
 * exige además que `type` del body coincida con él.
 */
const createParser =
  <E>(schemas: Readonly<Record<string, z.ZodType<E>>>): EventParser<E> =>
  (routingKey, content) => {
    const schema = Object.hasOwn(schemas, routingKey) ? schemas[routingKey] : undefined;
    if (!schema) {
      return { ok: false, reason: `unknown event type "${routingKey}"` };
    }

    let body: unknown;
    try {
      body = JSON.parse(content.toString('utf8'));
    } catch {
      return { ok: false, reason: 'body is not valid JSON' };
    }

    const result = schema.safeParse(body);
    if (!result.success) {
      return { ok: false, reason: describeIssues(result.error), eventId: rootEventId(body) };
    }
    return { ok: true, event: result.data };
  };

export const parseServersEvent: EventParser<ServersEvent> = createParser<ServersEvent>({
  'membership.added': membershipAddedSchema,
  'membership.revoked': membershipRevokedSchema,
  'server.deleted': serverDeletedSchema,
  'channel.deleted': channelDeletedSchema,
  'server.suspended': serverSuspendedSchema,
  'server.reactivated': serverReactivatedSchema,
  'server.updated': serverUpdatedSchema,
  'report.created': reportCreatedSchema,
  'report.resolved': reportResolvedSchema,
  'member.timeout.updated': memberTimeoutUpdatedSchema,
  'member.timeout.expired': memberTimeoutExpiredSchema,
  'ownership.transfer.requested': ownershipTransferRequestedSchema,
  'ownership.transfer.rejected': ownershipTransferRejectedSchema,
  'ownership.transfer.cancelled': ownershipTransferCancelledSchema,
  'ownership.transferred': ownershipTransferredSchema,
});

export const parseMessagingEvent: EventParser<MessagingEvent> = createParser<MessagingEvent>({
  'message.created': messageCreatedSchema,
  'message.deleted': messageDeletedSchema,
  'dm.created': dmCreatedSchema,
});

export const parseVoiceEvent: EventParser<VoiceEvent> = createParser<VoiceEvent>({
  'call.incoming': callIncomingSchema,
});

export const parsePlatformEvent = createParser<PlatformStatusUpdatedEvent>({
  'platform.status.updated': platformStatusUpdatedSchema,
});

export const parseUsersEvent: EventParser<UsersEvent> = createParser<UsersEvent>({
  'friend.request.created': friendRequestCreatedSchema,
  'friend.request.accepted': friendRequestAcceptedSchema,
  'friend.removed': friendRemovedSchema,
});
