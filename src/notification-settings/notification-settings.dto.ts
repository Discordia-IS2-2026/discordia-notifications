import { z } from 'zod';

import { BadRequestError } from '../http/errors.js';
import { isUuid } from '../http/identity.js';
import { NOTIFICATION_LEVELS } from './resolve.js';
import type { ScopeSetting } from './resolve.js';

const settingShape = {
  level: z.enum(NOTIFICATION_LEVELS).nullable(),
  muted: z.boolean(),
};
const serverSettingSchema = z.strictObject(settingShape);
const channelSettingSchema = z.strictObject({
  ...settingShape,
  serverId: z.string().refine(isUuid),
});

const LEVELS_TEXT = '"all" | "mentions" | "none" | null';

/** Body de PUT /notification-settings/servers/{serverId}: exactamente `{ level, muted }`. */
export const parseServerSetting = (body: unknown): ScopeSetting => {
  const result = serverSettingSchema.safeParse(body);
  if (!result.success) {
    throw new BadRequestError(`body must be { "level": ${LEVELS_TEXT}, "muted": boolean }`);
  }
  return result.data;
};

/** Body de PUT /notification-settings/channels/{channelId}: `{ serverId, level, muted }`. */
export const parseChannelSetting = (body: unknown): ScopeSetting & { serverId: string } => {
  const result = channelSettingSchema.safeParse(body);
  if (!result.success) {
    throw new BadRequestError(
      `body must be { "serverId": "<uuid>", "level": ${LEVELS_TEXT}, "muted": boolean }`,
    );
  }
  return { ...result.data, serverId: result.data.serverId.toLowerCase() };
};

/**
 * Query de GET /notification-settings/effective: `serverId`, `channelId` opcional y,
 * si el canal es un hilo, `parentChannelId` opcional (su canal padre).
 */
export const parseEffectiveQuery = (
  params: URLSearchParams,
): { serverId: string; channelId: string | null; parentChannelId: string | null } => {
  const serverId = params.get('serverId');
  const channelId = params.get('channelId');
  const parentChannelId = params.get('parentChannelId');
  if (!isUuid(serverId)) throw new BadRequestError('serverId must be a UUID');
  if (channelId !== null && !isUuid(channelId)) {
    throw new BadRequestError('channelId must be a UUID');
  }
  if (parentChannelId !== null && (channelId === null || !isUuid(parentChannelId))) {
    throw new BadRequestError('parentChannelId must be a UUID and needs channelId');
  }
  return {
    serverId: serverId.toLowerCase(),
    channelId: channelId?.toLowerCase() ?? null,
    parentChannelId: parentChannelId?.toLowerCase() ?? null,
  };
};
