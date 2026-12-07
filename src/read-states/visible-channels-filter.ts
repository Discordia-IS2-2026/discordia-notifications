import type { Logger } from 'pino';

import type { ChannelVisibility } from '../visibility/channel-visibility.js';

/** Por defecto, como mucho un warn por minuto cuando no se sabe qué canales ve el usuario. */
export const DEFAULT_UNKNOWN_VISIBILITY_LOG_INTERVAL_MS = 60_000;

export interface VisibleChannelsFilterOptions {
  visibility: ChannelVisibility;
  logger: Logger;
  logIntervalMs?: number;
  now?: () => number;
}

/**
 * Qué canales de una lista ve el usuario, para GET /read-states y el historial (H-06):
 * lo que no ve no cuenta como sin leer ni aparece. Si servers no responde, null y el
 * caller devuelve todo como antes (fail-open), con un warn limitado para que no pase en
 * silencio sin inundar los logs.
 */
export type VisibleChannelsFilter = (
  userId: string,
  channelIds: readonly string[],
) => Promise<ReadonlySet<string> | null>;

export const createVisibleChannelsFilter = ({
  visibility,
  logger,
  logIntervalMs = DEFAULT_UNKNOWN_VISIBILITY_LOG_INTERVAL_MS,
  now = Date.now,
}: VisibleChannelsFilterOptions): VisibleChannelsFilter => {
  let lastLogAt = -Infinity;
  let suppressed = 0;
  return async (userId, channelIds) => {
    if (channelIds.length === 0) return new Set();
    const visible = await visibility.visibleChannels(userId, channelIds);
    if (visible) return visible;
    const current = now();
    if (current - lastLogAt < logIntervalMs) {
      suppressed += 1;
    } else {
      logger.warn(
        { userId, channels: channelIds.length, suppressedSinceLastLog: suppressed },
        'channel visibility unknown: unread and history returned unfiltered (fail-open)',
      );
      lastLogAt = current;
      suppressed = 0;
    }
    return null;
  };
};
