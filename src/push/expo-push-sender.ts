import { setTimeout as sleepFor } from 'node:timers/promises';

import type { Logger } from 'pino';
import { z } from 'zod';

import type { ExpoPushData } from './payload.js';
import type { ExpoPushTarget } from './push.repository.js';
import { pushErrorStatus } from './web-push-sender.js';

// Expo Push Service (https://docs.expo.dev/push-notifications/sending-notifications/):
// manda a FCM (Android) o APNs (iOS) por nosotros, con el ExponentPushToken[...]
// del dispositivo.
export const EXPO_PUSH_SEND_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_PUSH_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';

/** Límites de la API: mensajes por request de envío e ids por request de receipts. */
export const MAX_MESSAGES_PER_REQUEST = 100;
export const MAX_RECEIPTS_PER_REQUEST = 1000;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000];
/** Expo recomienda pedir los receipts unos 15 minutos después del envío. */
const DEFAULT_RECEIPT_DELAY_MS = 15 * 60 * 1000;

/** El dispositivo ya no recibe push (app desinstalada, token vencido): se borra. */
const DEVICE_NOT_REGISTERED = 'DeviceNotRegistered';

/** Lo que ve el usuario y los datos para abrir la conversación al tocarla. */
export interface ExpoPushContent {
  title: string;
  body: string;
  data: ExpoPushData;
  /** Segundos que Expo guarda el aviso si el dispositivo está offline (una llamada no sirve tarde). */
  ttl?: number;
}

/** Corre `task` dentro de `delayMs`; devuelve cómo cancelarla. */
export type Schedule = (task: () => Promise<void>, delayMs: number) => () => void;

export interface ExpoPushSender {
  /**
   * Manda el mismo contenido a todos los dispositivos, en lotes de 100. Nunca
   * tira: los fallos van a los logs y los dispositivos no registrados se borran.
   */
  send(targets: readonly ExpoPushTarget[], content: ExpoPushContent): Promise<void>;
  /** Cancela las consultas de receipts pendientes (apagado ordenado). */
  close(): void;
}

export interface ExpoPushSenderOptions {
  logger: Logger;
  /** Borra un dispositivo que Expo dio por no registrado (PushRepository#deleteTarget). */
  removeTarget: (id: string) => Promise<void>;
  /** EXPO_ACCESS_TOKEN: solo si el proyecto tiene activada la seguridad de push. */
  accessToken?: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Espera antes de cada reintento de un error transitorio (su largo = reintentos). */
  retryDelaysMs?: readonly number[];
  /** Cuánto después del envío se piden los receipts. */
  receiptDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  schedule?: Schedule;
}

// Respuestas de la API. Un ticket por mensaje, en el mismo orden del envío; los
// receipts, por id de ticket. `details.error` es el código que importa.
const errorDetails = z.object({ error: z.string().optional() }).optional();
const ticketSchema = z.union([
  z.object({ status: z.literal('ok'), id: z.string() }),
  z.object({ status: z.literal('error'), details: errorDetails }),
]);
const sendResponseSchema = z.object({ data: z.array(ticketSchema) });
const receiptSchema = z.union([
  z.object({ status: z.literal('ok') }),
  z.object({ status: z.literal('error'), details: errorDetails }),
]);
const receiptsResponseSchema = z.object({ data: z.record(z.string(), receiptSchema) });

/** Sin status (red o timeout), 429 o 5xx: puede andar si se reintenta (mismo criterio que notifier.ts). */
const isTransient = (status: number | undefined) =>
  status === undefined || status === 429 || status >= 500;

/** Código o nombre del error (ECONNRESET, TimeoutError…), nunca el mensaje. */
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

const defaultSchedule: Schedule = (task, delayMs) => {
  const timer = setTimeout(() => void task(), delayMs);
  // No mantiene vivo el proceso: si se apaga antes, esos receipts se pierden (aceptado).
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * Sender de Expo Push con fetch nativo (sin SDK). Los receipts se piden una sola
 * vez, en memoria: si el proceso se reinicia antes, se pierden y esos tokens se
 * limpian en el próximo envío que falle (best effort, como el resto del push).
 */
export const createExpoPushSender = ({
  logger,
  removeTarget,
  accessToken = null,
  fetch: fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  receiptDelayMs = DEFAULT_RECEIPT_DELAY_MS,
  sleep = (ms) => sleepFor(ms),
  schedule = defaultSchedule,
}: ExpoPushSenderOptions): ExpoPushSender => {
  const pendingReceipts = new Set<() => void>();
  let closed = false;

  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
  };

  /** POST JSON a la API. Rechaza con `statusCode` si respondió con error, o sin él si falló la red. */
  const post = async (url: string, body: unknown): Promise<unknown> => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Expo push service responded ${response.status}`), {
        statusCode: response.status,
      });
    }
    return response.json();
  };

  /** Un request con reintentos solo para errores transitorios. undefined si no se pudo. */
  const withRetries = async (
    what: string,
    ids: Record<string, unknown>,
    run: () => Promise<unknown>,
  ): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        const statusCode = pushErrorStatus(error);
        const retryDelay = retryDelaysMs[attempt];
        if (!isTransient(statusCode) || retryDelay === undefined) {
          logger.warn(
            { ...ids, statusCode, errorCode: errorCode(error), attempts: attempt + 1 },
            isTransient(statusCode) ? `${what} failed after retries` : `${what} rejected`,
          );
          return undefined;
        }
        await sleep(retryDelay);
      }
    }
  };

  /** Un ticket o receipt con error: DeviceNotRegistered borra el dispositivo; el resto, al log. */
  const handleError = async (subscriptionId: string, error: string | undefined, stage: string) => {
    if (error !== DEVICE_NOT_REGISTERED) {
      logger.warn({ subscriptionId, error, stage }, 'expo push rejected');
      return;
    }
    try {
      await removeTarget(subscriptionId);
      logger.info({ subscriptionId, stage }, 'expo device not registered; removed');
    } catch (removeError) {
      logger.warn(
        { subscriptionId, stage, errorCode: errorCode(removeError) },
        'expo device not registered; could not remove it',
      );
    }
  };

  /** Pide los receipts de los tickets aceptados (ticketId -> subscriptionId). Nunca tira. */
  const checkReceipts = async (tickets: ReadonlyMap<string, string>): Promise<void> => {
    try {
      for (const ids of chunk([...tickets.keys()], MAX_RECEIPTS_PER_REQUEST)) {
        const response = await withRetries('expo push receipts', { tickets: ids.length }, () =>
          post(EXPO_PUSH_RECEIPTS_URL, { ids }),
        );
        if (response === undefined) continue;
        const parsed = receiptsResponseSchema.safeParse(response);
        if (!parsed.success) {
          logger.warn({ tickets: ids.length }, 'expo push receipts: unexpected response');
          continue;
        }
        // Un id que no vino todavía no tiene receipt (o ya venció): se ignora.
        for (const [ticketId, receipt] of Object.entries(parsed.data.data)) {
          const subscriptionId = tickets.get(ticketId);
          if (receipt.status === 'error' && subscriptionId) {
            await handleError(subscriptionId, receipt.details?.error, 'receipt');
          }
        }
      }
    } catch (error) {
      logger.warn({ errorCode: errorCode(error) }, 'expo push receipts failed');
    }
  };

  const scheduleReceipts = (tickets: ReadonlyMap<string, string>): void => {
    if (closed) return;
    let done = false;
    let cancel: () => void = () => undefined;
    cancel = schedule(async () => {
      done = true;
      pendingReceipts.delete(cancel);
      await checkReceipts(tickets);
    }, receiptDelayMs);
    if (!done) pendingReceipts.add(cancel);
  };

  const sendChunk = async (targets: readonly ExpoPushTarget[], content: ExpoPushContent) => {
    // Solo ids en los logs: nunca el token del dispositivo.
    const ids = { subscriptionIds: targets.map((target) => target.id) };
    const messages = targets.map((target) => ({
      to: target.token,
      title: content.title,
      body: content.body,
      data: content.data,
      sound: 'default',
      priority: 'high',
      channelId: 'default',
      ...(content.ttl === undefined ? {} : { ttl: content.ttl }),
    }));
    const response = await withRetries('expo push', ids, () => post(EXPO_PUSH_SEND_URL, messages));
    if (response === undefined) return;

    const parsed = sendResponseSchema.safeParse(response);
    if (!parsed.success || parsed.data.data.length !== targets.length) {
      logger.warn(ids, 'expo push: unexpected response');
      return;
    }

    const accepted = new Map<string, string>();
    for (const [index, ticket] of parsed.data.data.entries()) {
      const target = targets[index]!;
      if (ticket.status === 'ok') {
        accepted.set(ticket.id, target.id);
        logger.debug({ subscriptionId: target.id }, 'expo push accepted');
      } else {
        await handleError(target.id, ticket.details?.error, 'ticket');
      }
    }
    if (accepted.size > 0) scheduleReceipts(accepted);
  };

  return {
    send: async (targets, content) => {
      try {
        for (const batch of chunk(targets, MAX_MESSAGES_PER_REQUEST)) {
          await sendChunk(batch, content);
        }
      } catch (error) {
        logger.warn({ errorCode: errorCode(error) }, 'expo push failed');
      }
    },
    close: () => {
      closed = true;
      for (const cancel of pendingReceipts) cancel();
      pendingReceipts.clear();
    },
  };
};
