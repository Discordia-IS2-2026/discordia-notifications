import { setTimeout as sleepFor } from 'node:timers/promises';

import type { Logger } from 'pino';
import { z } from 'zod';

/**
 * Quién puede ver un canal (VIEW_CHANNEL), según discordia-servers. Es la única
 * llamada sincrónica del servicio (ADR 0005): se hace después del commit, nunca
 * dentro de una transacción.
 */
export interface ChannelVisibility {
  /**
   * Los usuarios de `userIds` que pueden ver el canal. null si no se pudo saber
   * (servers caído, timeout, circuito abierto): el caller no notifica (fail-closed).
   */
  visibleUsers(channelId: string, userIds: readonly string[]): Promise<Set<string> | null>;
  /**
   * Los canales de `channelIds` que userId puede ver (un hilo, si ve su canal padre),
   * con la misma caché por canal y usuario. null si no se pudo saber; cada caller
   * decide: los no leídos e historial devuelven todo (fail-open), los avisos nada.
   */
  visibleChannels(userId: string, channelIds: readonly string[]): Promise<Set<string> | null>;
}

export interface ChannelVisibilityOptions {
  /** SERVERS_SERVICE_URL (ej. http://servers:4020). */
  baseUrl: string;
  /** INTERNAL_SERVICE_TOKEN: si está, va en x-internal-token. */
  internalToken?: string | null;
  logger: Logger;
  fetch?: typeof fetch;
  /** Cuánto vale una respuesta en la caché (por canal y usuario). */
  ttlMs?: number;
  timeoutMs?: number;
  /** Espera antes de cada reintento (su largo = reintentos). */
  retryDelaysMs?: readonly number[];
  /** Fallos seguidos (ya con reintentos) que abren el circuito. */
  failureThreshold?: number;
  /** Cuánto queda abierto el circuito antes de volver a probar. */
  cooldownMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Límite del endpoint de servers: ids por request (lo que entra en su body de 16 KiB). */
export const MAX_VISIBILITY_USER_IDS = 400;

const DEFAULT_TTL_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_RETRY_DELAYS_MS = [200, 400];
const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

const responseSchema = z.object({ visibleUserIds: z.array(z.string()) });
const channelsResponseSchema = z.object({ visibleChannelIds: z.array(z.string()) });

/** Canal que servers no conoce (borrado): nadie lo ve. No es un fallo. */
class ChannelNotFound extends Error {}

/** Sin status (red o timeout), 429 o 5xx: puede andar si se reintenta. */
const isTransient = (status: number | undefined) =>
  status === undefined || status === 429 || status >= 500;

const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'statusCode' in error
    ? (error.statusCode as number)
    : undefined;

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  return error instanceof Error ? error.name : undefined;
};

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

/**
 * POST /internal/channels/{channelId}/visibility de discordia-servers, con caché
 * por canal y usuario (TTL corto), reintentos con backoff y circuit breaker: con
 * servers caído, después de unos fallos seguidos deja de llamarlo por un rato y
 * responde null en el acto.
 */
export const createChannelVisibility = ({
  baseUrl,
  internalToken = null,
  logger,
  fetch: fetchImpl = fetch,
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now,
  sleep = (ms) => sleepFor(ms),
}: ChannelVisibilityOptions): ChannelVisibility => {
  const cache = new Map<string, Map<string, { visible: boolean; expiresAt: number }>>();
  let consecutiveFailures = 0;
  let openUntil = 0;

  const base = baseUrl.replace(/\/$/, '');
  const url = (channelId: string) =>
    `${base}/internal/channels/${encodeURIComponent(channelId)}/visibility`;
  const userUrl = (userId: string) =>
    `${base}/internal/users/${encodeURIComponent(userId)}/visible-channels`;

  const post = async <T>(
    target: string,
    body: unknown,
    parse: (data: unknown) => T | undefined,
  ): Promise<T> => {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(internalToken ? { 'x-internal-token': internalToken } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) throw new ChannelNotFound();
    if (!response.ok) {
      throw Object.assign(new Error(`servers responded ${response.status}`), {
        statusCode: response.status,
      });
    }
    const parsed = parse(await response.json());
    if (parsed === undefined) {
      throw Object.assign(new Error('unexpected visibility response'), { statusCode: 502 });
    }
    return parsed;
  };

  const request = (channelId: string, userIds: readonly string[]): Promise<string[]> =>
    post(
      url(channelId),
      { userIds },
      (data) => responseSchema.safeParse(data).data?.visibleUserIds,
    );

  const requestChannels = (userId: string, channelIds: readonly string[]): Promise<string[]> =>
    post(
      userUrl(userId),
      { channelIds },
      (data) => channelsResponseSchema.safeParse(data).data?.visibleChannelIds,
    );

  /** Un request con reintentos solo para errores transitorios; tira si no se pudo. */
  const withRetries = async (send: () => Promise<string[]>) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send();
      } catch (error) {
        const retryDelay = retryDelaysMs[attempt];
        if (
          error instanceof ChannelNotFound ||
          !isTransient(statusOf(error)) ||
          retryDelay === undefined
        ) {
          throw error;
        }
        await sleep(retryDelay);
      }
    }
  };

  const remember = (
    channelId: string,
    userIds: readonly string[],
    visible: ReadonlySet<string>,
  ) => {
    const entries = cache.get(channelId) ?? new Map();
    const expiresAt = now() + ttlMs;
    for (const userId of userIds) entries.set(userId, { visible: visible.has(userId), expiresAt });
    cache.set(channelId, entries);
  };

  return {
    visibleUsers: async (rawChannelId, userIds) => {
      // En minúscula: la caché la comparte visibleChannels.
      const channelId = rawChannelId.toLowerCase();
      const ids = [...new Set(userIds.map((id) => id.toLowerCase()))];
      if (ids.length === 0) return new Set();

      const current = now();
      const entries = cache.get(channelId);
      const visible = new Set<string>();
      const missing: string[] = [];
      for (const id of ids) {
        const entry = entries?.get(id);
        if (entry && entry.expiresAt > current) {
          if (entry.visible) visible.add(id);
        } else {
          missing.push(id);
        }
      }
      if (missing.length === 0) return visible;

      if (current < openUntil) {
        logger.debug({ channelId }, 'channel visibility skipped: circuit open');
        return null;
      }

      try {
        for (const batch of chunk(missing, MAX_VISIBILITY_USER_IDS)) {
          const allowed = new Set(
            (await withRetries(() => request(channelId, batch))).map((id) => id.toLowerCase()),
          );
          remember(channelId, batch, allowed);
          for (const id of batch) if (allowed.has(id)) visible.add(id);
        }
        consecutiveFailures = 0;
        return visible;
      } catch (error) {
        if (error instanceof ChannelNotFound) {
          // Borrado (o nunca existió) en servers: nadie lo ve. No cuenta como fallo.
          consecutiveFailures = 0;
          remember(channelId, missing, new Set());
          return visible;
        }
        consecutiveFailures += 1;
        const opened = consecutiveFailures >= failureThreshold;
        if (opened) openUntil = now() + cooldownMs;
        logger.warn(
          {
            channelId,
            statusCode: statusOf(error),
            errorCode: errorCode(error),
            consecutiveFailures,
            circuitOpen: opened,
          },
          'channel visibility unavailable; not notifying (fail-closed)',
        );
        return null;
      }
    },

    visibleChannels: async (userId, channelIds) => {
      const user = userId.toLowerCase();
      const ids = [...new Set(channelIds.map((id) => id.toLowerCase()))];
      if (ids.length === 0) return new Set();

      const current = now();
      const visible = new Set<string>();
      const missing: string[] = [];
      for (const id of ids) {
        const entry = cache.get(id)?.get(user);
        if (entry && entry.expiresAt > current) {
          if (entry.visible) visible.add(id);
        } else {
          missing.push(id);
        }
      }
      if (missing.length === 0) return visible;

      if (current < openUntil) {
        logger.debug({ userId: user }, 'channel visibility skipped: circuit open');
        return null;
      }

      try {
        for (const batch of chunk(missing, MAX_VISIBILITY_USER_IDS)) {
          const allowed = new Set(
            (await withRetries(() => requestChannels(user, batch))).map((id) => id.toLowerCase()),
          );
          for (const channelId of batch) {
            remember(channelId, [user], allowed.has(channelId) ? new Set([user]) : new Set());
            if (allowed.has(channelId)) visible.add(channelId);
          }
        }
        consecutiveFailures = 0;
        return visible;
      } catch (error) {
        consecutiveFailures += 1;
        const opened = consecutiveFailures >= failureThreshold;
        if (opened) openUntil = now() + cooldownMs;
        logger.warn(
          {
            userId: user,
            statusCode: statusOf(error),
            errorCode: errorCode(error),
            consecutiveFailures,
            circuitOpen: opened,
          },
          'user channel visibility unavailable',
        );
        return null;
      }
    },
  };
};

/** Sin SERVERS_SERVICE_URL: nunca se sabe quién ve el canal, así que no se notifica. */
export const unavailableVisibility: ChannelVisibility = {
  visibleUsers: async () => null,
  visibleChannels: async () => null,
};

/** Para tests (y usos sin servers): todos ven todos los canales. */
export const everyoneCanSee: ChannelVisibility = {
  visibleUsers: async (_channelId, userIds) => new Set(userIds.map((id) => id.toLowerCase())),
  visibleChannels: async (_userId, channelIds) => new Set(channelIds.map((id) => id.toLowerCase())),
};
