import type { IncomingMessage, ServerResponse } from 'node:http';

import { BadRequestError, MethodNotAllowedError, NotFoundError } from '../http/errors.js';
import { getUserId, isUuid } from '../http/identity.js';
import { readJson, sendJson } from '../http/json.js';
import { noopNotifier } from '../realtime/notifier.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import {
  parseChannelSetting,
  parseEffectiveQuery,
  parseServerSetting,
} from './notification-settings.dto.js';
import type {
  NotificationSettingRow,
  NotificationSettingsRepository,
} from './notification-settings.repository.js';
import { resolveChannelNotificationLevel } from './resolve.js';

const sendNoContent = (res: ServerResponse): void => {
  res.writeHead(204);
  res.end();
};

const toServerSetting = ({ serverId, level, muted }: NotificationSettingRow) => ({
  serverId,
  level,
  muted,
});

const toChannelSetting = ({ serverId, scopeId, level, muted }: NotificationSettingRow) => ({
  serverId,
  channelId: scopeId,
  level,
  muted,
});

/**
 * Preferencias de notificación por canal y servidor (#64 y #65, ADR 0005). Mismo
 * orden de validación que el resto: método, parámetros de ruta, identidad y body.
 * Cada usuario solo ve y edita lo suyo, y para guardar tiene que ser miembro activo
 * del servidor. Después de cada cambio, notification_settings.updated a las otras
 * pestañas y dispositivos del usuario.
 */
export class NotificationSettingsController {
  constructor(
    private readonly repository: NotificationSettingsRepository,
    private readonly realtime: RealtimeNotifier = noopNotifier,
  ) {}

  async list(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    const userId = getUserId(req.headers);
    const rows = await this.repository.list(userId);
    res.setHeader('Cache-Control', 'private, no-store');
    sendJson(res, 200, {
      servers: rows.filter((row) => row.scopeType === 'server').map(toServerSetting),
      channels: rows.filter((row) => row.scopeType === 'channel').map(toChannelSetting),
    });
  }

  /** PUT guarda el nivel y el silenciado del servidor; DELETE vuelve al default. */
  async server(
    req: IncomingMessage,
    res: ServerResponse,
    serverId: string | undefined,
  ): Promise<void> {
    if (req.method !== 'PUT' && req.method !== 'DELETE') {
      throw new MethodNotAllowedError(['PUT', 'DELETE']);
    }
    if (!isUuid(serverId)) throw new BadRequestError('serverId must be a UUID');
    const id = serverId.toLowerCase();
    const userId = getUserId(req.headers);

    if (req.method === 'DELETE') {
      await this.repository.remove(userId, 'server', id);
      sendNoContent(res);
      this.realtime.settingsUpdated(userId, {
        scopeType: 'server',
        scopeId: id,
        serverId: id,
        level: null,
        muted: false,
      });
      return;
    }

    const setting = parseServerSetting(await readJson(req));
    if (!(await this.repository.isActiveMember(userId, id))) {
      throw new NotFoundError('server not found');
    }
    const saved = await this.repository.save(userId, { type: 'server', id, serverId: id }, setting);
    sendJson(res, 200, toServerSetting(saved));
    this.realtime.settingsUpdated(userId, saved);
  }

  /**
   * PUT guarda el nivel y el silenciado del canal (con su serverId en el body);
   * DELETE vuelve a heredar del servidor. Si el canal ya es conocido (llegó algún
   * evento suyo), tiene que ser de ese servidor y no estar borrado; si no, se guarda
   * igual: solo afecta las notificaciones propias.
   */
  async channel(
    req: IncomingMessage,
    res: ServerResponse,
    channelId: string | undefined,
  ): Promise<void> {
    if (req.method !== 'PUT' && req.method !== 'DELETE') {
      throw new MethodNotAllowedError(['PUT', 'DELETE']);
    }
    if (!isUuid(channelId)) throw new BadRequestError('channelId must be a UUID');
    const id = channelId.toLowerCase();
    const userId = getUserId(req.headers);

    if (req.method === 'DELETE') {
      const serverId = await this.repository.remove(userId, 'channel', id);
      sendNoContent(res);
      if (serverId) {
        this.realtime.settingsUpdated(userId, {
          scopeType: 'channel',
          scopeId: id,
          serverId,
          level: null,
          muted: false,
        });
      }
      return;
    }

    const { serverId, ...setting } = parseChannelSetting(await readJson(req));
    if (!(await this.repository.isActiveMember(userId, serverId))) {
      throw new NotFoundError('server not found');
    }
    const known = await this.repository.knownChannel(id);
    if (known && (known.deleted || (known.serverId !== null && known.serverId !== serverId))) {
      throw new NotFoundError('channel not found');
    }
    const saved = await this.repository.save(userId, { type: 'channel', id, serverId }, setting);
    sendJson(res, 200, toChannelSetting(saved));
    this.realtime.settingsUpdated(userId, saved);
  }

  /** Nivel efectivo para un servidor (y un canal): qué recibiría ahora y de dónde sale. */
  async effective(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    const userId = getUserId(req.headers);
    const { serverId, channelId, parentChannelId } = parseEffectiveQuery(
      new URL(req.url ?? '/', 'http://notifications').searchParams,
    );
    if (!(await this.repository.isActiveMember(userId, serverId))) {
      throw new NotFoundError('server not found');
    }
    const settings = await this.repository.find(
      userId,
      serverId,
      channelId ?? undefined,
      parentChannelId ?? undefined,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    sendJson(res, 200, {
      serverId,
      channelId,
      ...resolveChannelNotificationLevel(channelId ? settings : { server: settings.server }),
    });
  }
}
