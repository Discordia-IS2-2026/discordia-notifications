import { isIP } from 'node:net';

import { BadRequestError } from '../http/errors.js';

/** Lo que guarda POST /push/subscriptions (las claves de PushSubscription.toJSON()). */
export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
}

// Límites holgados: un endpoint real ronda los 200-500 caracteres, p256dh son
// 65 bytes y auth 16 bytes en base64url.
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_KEY_LENGTH = 256;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

/**
 * El push service al que se le va a hacer el POST: https y con nombre de host.
 * Rechaza IPs literales y localhost para que una suscripción no pueda apuntar
 * el servicio contra la red interna.
 */
export const isValidPushEndpoint = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > MAX_ENDPOINT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    host !== '' &&
    host !== 'localhost' &&
    !host.endsWith('.localhost') &&
    isIP(host) === 0
  );
};

const isKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_KEY_LENGTH && BASE64URL.test(value);

/**
 * Body de POST /push/subscriptions: `{ endpoint, keys: { p256dh, auth } }`, la
 * forma de `PushSubscription.toJSON()` del navegador (acepta e ignora su
 * `expirationTime`).
 */
export const parsePushSubscription = (body: unknown): PushSubscriptionInput => {
  if (
    !isObject(body) ||
    !hasOnlyKeys(body, ['endpoint', 'keys', 'expirationTime']) ||
    !isObject(body.keys) ||
    !hasOnlyKeys(body.keys, ['p256dh', 'auth'])
  ) {
    throw new BadRequestError('body must be { "endpoint": "...", "keys": { "p256dh", "auth" } }');
  }
  if (!isValidPushEndpoint(body.endpoint)) {
    throw new BadRequestError('endpoint must be an https URL of a push service');
  }
  const { p256dh, auth } = body.keys;
  if (!isKey(p256dh) || !isKey(auth)) {
    throw new BadRequestError('keys.p256dh and keys.auth must be base64url strings');
  }
  return { endpoint: body.endpoint, p256dh, auth };
};

/** Body de DELETE /push/subscriptions: exactamente `{ endpoint }`. */
export const parsePushUnsubscription = (body: unknown): { endpoint: string } => {
  if (
    !isObject(body) ||
    !hasOnlyKeys(body, ['endpoint']) ||
    typeof body.endpoint !== 'string' ||
    body.endpoint === '' ||
    body.endpoint.length > MAX_ENDPOINT_LENGTH
  ) {
    throw new BadRequestError('body must be { "endpoint": "..." }');
  }
  return { endpoint: body.endpoint };
};

/** Body de PUT /push/preferences: exactamente `{ enabled: boolean }`. */
export const parsePushPreferences = (body: unknown): { enabled: boolean } => {
  if (!isObject(body) || !hasOnlyKeys(body, ['enabled']) || typeof body.enabled !== 'boolean') {
    throw new BadRequestError('body must be { "enabled": true | false }');
  }
  return { enabled: body.enabled };
};
