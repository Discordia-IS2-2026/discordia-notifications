import type { IncomingMessage, ServerResponse } from 'node:http';

import { MethodNotAllowedError, NotFoundError } from '../http/errors.js';
import { getUserId } from '../http/identity.js';
import { readJson, sendJson } from '../http/json.js';
import { parsePushDevice, parsePushDeviceRemoval } from './push-device.dto.js';
import {
  parsePushPreferences,
  parsePushSubscription,
  parsePushUnsubscription,
} from './push-subscription.dto.js';
import type { PushRepository } from './push.repository.js';

const sendNoContent = (res: ServerResponse): void => {
  res.writeHead(204);
  res.end();
};

/**
 * API de push, con el mismo orden de validación que ReadStatesController:
 * método, identidad y recién después el body. Ninguna operación dispara un push.
 */
export class PushController {
  constructor(
    private readonly repository: PushRepository,
    /** null: push deshabilitado (sin VAPID). Las suscripciones y preferencias siguen andando. */
    private readonly vapidPublicKey: string | null,
  ) {}

  /** La clave pública para `pushManager.subscribe({ applicationServerKey })`. */
  async vapidKey(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
    getUserId(req.headers);
    if (!this.vapidPublicKey) throw new NotFoundError('push notifications are disabled');
    sendJson(res, 200, { publicKey: this.vapidPublicKey });
  }

  /** POST guarda (upsert por endpoint); DELETE borra la del usuario. Los dos responden 204. */
  async subscriptions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      throw new MethodNotAllowedError(['POST', 'DELETE']);
    }
    const userId = getUserId(req.headers);
    const body = await readJson(req);
    if (req.method === 'POST') {
      const subscription = parsePushSubscription(body);
      await this.repository.saveSubscription(
        userId,
        subscription,
        req.headers['user-agent'] ?? null,
      );
    } else {
      const { endpoint } = parsePushUnsubscription(body);
      await this.repository.deleteSubscription(userId, endpoint);
    }
    sendNoContent(res);
  }

  /**
   * Dispositivos mobile (Expo Push). POST guarda (upsert por token); DELETE borra
   * el del usuario. Los dos responden 204. No depende de VAPID.
   */
  async devices(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      throw new MethodNotAllowedError(['POST', 'DELETE']);
    }
    const userId = getUserId(req.headers);
    const body = await readJson(req);
    if (req.method === 'POST') {
      const device = parsePushDevice(body);
      await this.repository.upsertDevice(userId, device, req.headers['user-agent'] ?? null);
    } else {
      const { token } = parsePushDeviceRemoval(body);
      await this.repository.deleteDevice(userId, token);
    }
    sendNoContent(res);
  }

  async preferences(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'PUT') {
      throw new MethodNotAllowedError(['GET', 'PUT']);
    }
    const userId = getUserId(req.headers);
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.method === 'GET') {
      sendJson(res, 200, { enabled: await this.repository.isPushEnabled(userId) });
      return;
    }
    const { enabled } = parsePushPreferences(await readJson(req));
    await this.repository.setPushEnabled(userId, enabled);
    sendJson(res, 200, { enabled });
  }
}
