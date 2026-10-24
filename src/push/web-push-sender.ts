import webpush from 'web-push';

import type { VapidConfig } from '../config/index.js';
import type { WebPushTarget } from './push.repository.js';

export interface PushSendOptions {
  /** Segundos que el push service guarda el mensaje si el dispositivo está offline. */
  ttl: number;
  /** Timeout del request al push service, en ms. */
  timeoutMs: number;
}

/**
 * Manda un payload ya serializado a una suscripción. Rechaza con un error que
 * trae `statusCode` si el push service respondió con error (WebPushError), o
 * sin él si falló la red o el timeout.
 */
export interface PushSender {
  send(target: WebPushTarget, payload: string, options: PushSendOptions): Promise<void>;
}

/** El status del push service si el error vino de una respuesta HTTP; si no, undefined. */
export const pushErrorStatus = (error: unknown): number | undefined => {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  const { statusCode } = error;
  return typeof statusCode === 'number' ? statusCode : undefined;
};

/**
 * Sender real (Web Push con VAPID). Valida las claves al crearse, así una
 * configuración inválida falla en el arranque y no en cada envío.
 */
export const createWebPushSender = (vapid: VapidConfig): PushSender => {
  webpush.getVapidHeaders(
    'https://push.example.com',
    vapid.subject,
    vapid.publicKey,
    vapid.privateKey,
    'aes128gcm',
  );
  const vapidDetails = {
    subject: vapid.subject,
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
  };

  return {
    send: async (target, payload, { ttl, timeoutMs }) => {
      await webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        payload,
        { TTL: ttl, timeout: timeoutMs, urgency: 'high', vapidDetails },
      );
    },
  };
};
