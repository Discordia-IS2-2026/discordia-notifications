import type { IncomingMessage, ServerResponse } from 'node:http';

import { BadRequestError, MethodNotAllowedError, NotFoundError } from '../http/errors.js';
import { getUserId, isUuid } from '../http/identity.js';
import { readJson, sendJson } from '../http/json.js';
import { noopNotifier } from '../realtime/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { parseAckReadState } from './ack-read-state.dto.js';
import { encodeHistoryCursor, parseHistoryQuery } from './history-query.dto.js';
import { groupUnreadByServer, toHistoryItem, toUnreadDirects } from './read-states.repository.js';
import type { ReadStatesRepository } from './read-states.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface HistoryOptions {
  /** Ventana del historial en días (NOTIFICATION_HISTORY_DAYS). */
  days: number;
  /** Reloj inyectable para los tests. */
  now?: () => Date;
}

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
    private readonly historyOptions: HistoryOptions = { days: 30 },
  ) {}

  /**
   * Centro de notificaciones: menciones y DMs recibidos en los últimos N días,
   * del más nuevo al más viejo, paginados por cursor. Sin contenido.
   */
  async history(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    const userId = getUserId(req.headers);
    const { limit, cursor } = parseHistoryQuery(
      new URL(req.url ?? '/', 'http://notifications').searchParams,
    );
    const now = (this.historyOptions.now ?? (() => new Date()))();
    // Uno de más para saber si hay otra página sin pedirla.
    const rows = await this.repository.listHistory(userId, {
      since: new Date(now.getTime() - this.historyOptions.days * DAY_MS),
      limit: limit + 1,
      after: cursor,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    res.setHeader('Cache-Control', 'private, no-store');
    sendJson(res, 200, {
      items: page.map(toHistoryItem),
      nextCursor:
        rows.length > limit && last
          ? encodeHistoryCursor({ at: last.cursorAt, type: last.type, messageId: last.messageId })
          : null,
    });
  }

  async list(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    const userId = getUserId(req.headers);
    const [rows, directs] = await Promise.all([
      this.repository.listUnread(userId),
      this.repository.listUnreadDirects(userId),
    ]);
    res.setHeader('Cache-Control', 'private, no-store');
    // `servers` no cambia; `directs` se agrega al lado (compatibilidad).
    sendJson(res, 200, {
      servers: groupUnreadByServer(rows),
      directs: toUnreadDirects(directs),
    });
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

  /** Ack de una conversación de DM. Solo sus participantes: si no, 404. */
  async ackDirect(
    req: IncomingMessage,
    res: ServerResponse,
    conversationId: string | undefined,
  ): Promise<void> {
    if (req.method !== 'POST') throw new MethodNotAllowedError(['POST']);
    if (!isUuid(conversationId)) throw new BadRequestError('conversationId must be a UUID');
    const userId = getUserId(req.headers);
    const { readAt } = parseAckReadState(await readJson(req));
    const result = await this.repository.ackDirect(userId, conversationId, readAt);
    if (!result) throw new NotFoundError('conversation not found');
    sendNoContent(res);
    this.realtime.directRead(
      userId,
      conversationId.toLowerCase(),
      result.lastReadAt,
      result.unreadCount,
    );
  }

  async ackAll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') throw new MethodNotAllowedError(['POST']);
    const userId = getUserId(req.headers);
    const readAllAt = await this.repository.ackAll(userId);
    sendNoContent(res);
    this.realtime.allRead(userId, readAllAt);
  }
}
