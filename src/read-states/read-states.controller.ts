import type { IncomingMessage, ServerResponse } from 'node:http';

import { BadRequestError, MethodNotAllowedError } from '../http/errors.js';
import { getUserId, isUuid } from '../http/identity.js';
import { readJson, sendJson } from '../http/json.js';
import { noopNotifier } from '../realtime/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { parseAckReadState } from './ack-read-state.dto.js';
import { groupUnreadByServer } from './read-states.repository.js';
import type { ReadStatesRepository } from './read-states.repository.js';

const sendNoContent = (res: ServerResponse): void => {
  res.writeHead(204);
  res.end();
};

/**
 * Mismo orden de validación que los controllers de discordia-servers: método,
 * parámetros de ruta, identidad y recién después el body.
 */
export class ReadStatesController {
  constructor(
    private readonly repository: ReadStatesRepository,
    /** read_state.updated a las otras pestañas y dispositivos del usuario. No tira. */
    private readonly realtime: RealtimeNotifier = noopNotifier,
  ) {}

  async list(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    const userId = getUserId(req.headers);
    const rows = await this.repository.listUnread(userId);
    res.setHeader('Cache-Control', 'private, no-store');
    sendJson(res, 200, { servers: groupUnreadByServer(rows) });
  }

  /** No chequea membresía: solo mueve el señalador del propio usuario. */
  async ack(
    req: IncomingMessage,
    res: ServerResponse,
    channelId: string | undefined,
  ): Promise<void> {
    if (req.method !== 'POST') throw new MethodNotAllowedError(['POST']);
    if (!isUuid(channelId)) throw new BadRequestError('channelId must be a UUID');
    const userId = getUserId(req.headers);
    const { readAt } = parseAckReadState(await readJson(req));
    const { lastReadAt, mentionCount } = await this.repository.ack(userId, channelId, readAt);
    sendNoContent(res);
    // Ya commiteado: el emit va después y no afecta el 204.
    this.realtime.channelRead(userId, channelId.toLowerCase(), lastReadAt, mentionCount);
  }

  async ackAll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') throw new MethodNotAllowedError(['POST']);
    const userId = getUserId(req.headers);
    const readAllAt = await this.repository.ackAll(userId);
    sendNoContent(res);
    this.realtime.allRead(userId, readAllAt);
  }
}
