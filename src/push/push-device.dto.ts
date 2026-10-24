import { z } from 'zod';

import { BadRequestError } from '../http/errors.js';

export const PUSH_PLATFORMS = ['android', 'ios'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/** Lo que guarda POST /push/devices: un dispositivo mobile de Expo Push. */
export interface PushDeviceInput {
  token: string;
  platform: PushPlatform;
}

// ExponentPushToken[xxxx] (o el formato viejo ExpoPushToken[xxxx]). Límite holgado:
// un token real ronda los 41 caracteres.
const EXPO_PUSH_TOKEN = /^Expo(nent)?PushToken\[.+\]$/;
const MAX_TOKEN_LENGTH = 256;

const token = z.string().max(MAX_TOKEN_LENGTH).regex(EXPO_PUSH_TOKEN);

const deviceSchema = z.strictObject({ token, platform: z.enum(PUSH_PLATFORMS) });
const deviceRemovalSchema = z.strictObject({ token });

/** Body de POST /push/devices: exactamente `{ token, platform }`. */
export const parsePushDevice = (body: unknown): PushDeviceInput => {
  const result = deviceSchema.safeParse(body);
  if (!result.success) {
    throw new BadRequestError(
      'body must be { "token": "ExponentPushToken[...]", "platform": "android" | "ios" }',
    );
  }
  return result.data;
};

/** Body de DELETE /push/devices: exactamente `{ token }`. */
export const parsePushDeviceRemoval = (body: unknown): { token: string } => {
  const result = deviceRemovalSchema.safeParse(body);
  if (!result.success) {
    throw new BadRequestError('body must be { "token": "ExponentPushToken[...]" }');
  }
  return result.data;
};
