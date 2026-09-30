import { BadRequestError } from '../http/errors.js';
import { timeuuidToDate } from './timeuuid.js';

export interface AckReadStateInput {
  /** Timestamp del timeuuid: el del mensaje, no el reloj del cliente. */
  readAt: Date;
}

/** Body de POST /read-states/:channelId/ack: exactamente { "lastMessageId": "<timeuuid>" }. */
export const parseAckReadState = (body: unknown): AckReadStateInput => {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !('lastMessageId' in body)
  ) {
    throw new BadRequestError('body must be { "lastMessageId": "<timeuuid>" }');
  }

  const readAt = typeof body.lastMessageId === 'string' ? timeuuidToDate(body.lastMessageId) : null;
  if (!readAt) {
    throw new BadRequestError('lastMessageId must be a version 1 UUID (timeuuid)');
  }
  return { readAt };
};
