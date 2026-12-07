import { setTimeout as sleepFor } from 'node:timers/promises';

import type { Logger } from 'pino';

import type { ExpoPushSender } from './expo-push-sender.js';
import { buildExpoPushData, buildPushPayload } from './payload.js';
import type { PushEffect } from './payload.js';
import type { ExpoPushTarget, PushRepository, WebPushTarget } from './push.repository.js';
import { pushErrorStatus } from './web-push-sender.js';
import type { PushSender } from './web-push-sender.js';

export type { PushEffect } from './payload.js';

/**
 * Notificaciones push, análogo a RealtimeNotifier: se llama después del commit
 * y solo con eventos aplicados. publish no espera ni tira: los envíos corren en
 * segundo plano y un fallo va a los logs, sin afectar el ack a RabbitMQ.
 */
export interface PushNotifier {
  publish(effects: readonly PushEffect[]): void;
  /** Resuelve cuando terminaron los envíos en curso (apagado ordenado y tests). */
  drain(): Promise<void>;
}

export interface PushNotifierOptions {
  repository: Pick<
    PushRepository,
    | 'listTargets'
    | 'deleteTarget'
    | 'unreadMentions'
    | 'unreadDirectMessages'
    | 'channelUnread'
    | 'ownershipTransferCount'
  >;
  /** Web Push. null si falta VAPID: los navegadores no reciben nada, los dispositivos sí. */
  sender: PushSender | null;
  /** Expo Push (dispositivos mobile). null o ausente: los dispositivos no reciben nada. */
  expo?: ExpoPushSender | null;
  logger: Logger;
  /** Cuánto guarda el push service el aviso si el dispositivo está offline. */
  ttlSeconds?: number;
  /** Reloj en ms (tests). Decide si una llamada todavía suena y cuánto vale su TTL. */
  now?: () => number;
  timeoutMs?: number;
  /** Envíos web simultáneos como máximo, entre todos los usuarios (no limita a Expo). */
  concurrency?: number;
  /** Espera antes de cada reintento de un error transitorio (su largo = reintentos). */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TTL_SECONDS = 60 * 60;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 10;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000];

/** La suscripción ya no existe en el push service: se borra. */
const isGone = (status: number | undefined) => status === 404 || status === 410;
/** Sin status (red o timeout), 429 o 5xx: puede andar si se reintenta. */
const isTransient = (status: number | undefined) =>
  status === undefined || status === 429 || status >= 500;

/** Código del error de red (ECONNRESET, ETIMEDOUT…), nunca el mensaje: puede traer el endpoint. */
const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

/** Ejecuta como máximo `limit` tareas a la vez; las demás esperan su turno. */
const createLimiter = (limit: number) => {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
};

export const createPushNotifier = ({
  repository,
  sender,
  expo = null,
  logger,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  now = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleep = (ms) => sleepFor(ms),
}: PushNotifierOptions): PushNotifier => {
  const limit = createLimiter(concurrency);
  const inFlight = new Set<Promise<void>>();

  /** Un envío a una suscripción web, con reintentos solo para errores transitorios. */
  const sendTo = async (
    sender: PushSender,
    effect: PushEffect,
    target: WebPushTarget,
    payload: string,
    ttl: number,
  ) => {
    // Solo ids en los logs: nunca el endpoint ni las claves.
    const ids = { type: effect.type, userId: effect.userId, subscriptionId: target.id };
    for (let attempt = 0; ; attempt += 1) {
      try {
        await limit(() => sender.send(target, payload, { ttl, timeoutMs }));
        logger.debug({ ...ids, attempts: attempt + 1 }, 'push sent');
        return;
      } catch (error) {
        const statusCode = pushErrorStatus(error);
        if (isGone(statusCode)) {
          try {
            await repository.deleteTarget(target.id);
            logger.info({ ...ids, statusCode }, 'push subscription expired; removed');
          } catch (deleteError) {
            logger.warn(
              { ...ids, statusCode, errorCode: errorCode(deleteError) },
              'push subscription expired; could not remove it',
            );
          }
          return;
        }
        const retryDelay = retryDelaysMs[attempt];
        if (!isTransient(statusCode) || retryDelay === undefined) {
          logger.warn(
            { ...ids, statusCode, errorCode: errorCode(error), attempts: attempt + 1 },
            isTransient(statusCode) ? 'push failed after retries' : 'push rejected',
          );
          return;
        }
        await sleep(retryDelay);
      }
    }
  };

  const deliver = async (effect: PushEffect): Promise<void> => {
    const targets = await repository.listTargets(effect.userId);
    if (targets.length === 0) {
      logger.debug({ type: effect.type, userId: effect.userId }, 'push skipped: no targets');
      return;
    }
    // Una llamada no tiene conteo: vale mientras suena. Si ya venció (el evento se demoró
    // en la cola o en los reintentos) no se manda, y el TTL es lo que le queda de timbre:
    // un push que llega después de cortada la llamada solo confunde.
    let ttl = ttlSeconds;
    if (effect.type === 'call') {
      const remainingMs = Date.parse(effect.expiresAt) - now();
      if (!(remainingMs > 0)) {
        logger.debug({ type: effect.type, userId: effect.userId }, 'push skipped: call expired');
        return;
      }
      ttl = Math.max(1, Math.min(ttlSeconds, Math.ceil(remainingMs / 1000)));
    }
    // El conteo actual, ya commiteado: si el usuario lo leyó antes de llegar
    // acá (0), no hay nada que avisar.
    const count =
      effect.type === 'call'
        ? 1
        : effect.type === 'mention'
          ? await repository.unreadMentions(effect.userId, effect.channelId)
          : effect.type === 'message'
            ? Number(await repository.channelUnread(effect.userId, effect.channelId))
            : effect.type === 'ownership_transfer'
              ? await repository.ownershipTransferCount(
                  effect.userId,
                  effect.transferId,
                  effect.kind,
                )
              : await repository.unreadDirectMessages(effect.userId, effect.conversationId);
    if (count === 0) {
      logger.debug({ type: effect.type, userId: effect.userId }, 'push skipped: already read');
      return;
    }
    const payload = buildPushPayload(effect, count);
    const ids = { type: effect.type, userId: effect.userId };
    const browsers = targets.filter((target): target is WebPushTarget => target.kind === 'web');
    const devices = targets.filter((target): target is ExpoPushTarget => target.kind === 'expo');
    const sends: Array<Promise<void>> = [];

    if (browsers.length > 0) {
      if (sender) {
        const serialized = JSON.stringify(payload);
        sends.push(...browsers.map((target) => sendTo(sender, effect, target, serialized, ttl)));
      } else {
        logger.debug(
          { ...ids, targets: browsers.length },
          'web push skipped: VAPID not configured',
        );
      }
    }
    // Los dispositivos van en un solo envío batch por efecto, fuera del límite de
    // concurrencia de web. Mismo título y cuerpo; `data` solo con ids (sin la url web).
    if (devices.length > 0) {
      if (expo) {
        sends.push(
          expo.send(devices, {
            title: payload.title,
            body: payload.body,
            data: buildExpoPushData(effect),
            ...(effect.type === 'call' ? { ttl } : {}),
          }),
        );
      } else {
        logger.debug({ ...ids, targets: devices.length }, 'expo push skipped: not configured');
      }
    }
    await Promise.all(sends);
  };

  const track = (effect: PushEffect): void => {
    const delivery = deliver(effect)
      .catch((error: unknown) => {
        // Base caída o fallo inesperado: el evento ya se aplicó, el push se pierde.
        logger.warn(
          { type: effect.type, userId: effect.userId, errorCode: errorCode(error) },
          'push delivery failed',
        );
      })
      .finally(() => inFlight.delete(delivery));
    inFlight.add(delivery);
  };

  return {
    publish: (effects) => {
      for (const effect of effects) {
        try {
          track(effect);
        } catch (error) {
          logger.warn({ type: effect.type, errorCode: errorCode(error) }, 'push delivery failed');
        }
      }
    },
    drain: async () => {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
  };
};

/** Tests y usos sin push: no manda nada. */
export const noopPushNotifier: PushNotifier = {
  publish: () => undefined,
  drain: async () => undefined,
};
