// Única definición del nivel efectivo de notificación (ADR 0005). La usan el
// procesador de eventos (qué notificar y a quién) y la API (/effective).

export const NOTIFICATION_LEVELS = ['all', 'mentions', 'none'] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

export type NotificationScope = 'server' | 'channel';

/** Sin configuración: lo de siempre, solo las menciones avisan. */
export const DEFAULT_NOTIFICATION_LEVEL: NotificationLevel = 'mentions';

/** Lo que el usuario configuró en un scope. level null = heredar. */
export interface ScopeSetting {
  level: NotificationLevel | null;
  muted: boolean;
}

export interface EffectiveNotificationLevel {
  level: NotificationLevel;
  /** true si el nivel sale de un silenciado (del canal o del servidor). */
  muted: boolean;
  /** De dónde salió: el canal, el servidor o el default. */
  source: NotificationScope | 'default';
}

/**
 * - Servidor silenciado: absoluto, ningún canal avisa aunque tenga su propio nivel.
 * - Si no: canal silenciado → 'none'; si no, el nivel del canal, el del servidor o
 *   el default, en ese orden (gana el más específico que no herede).
 */
export const resolveNotificationLevel = ({
  server,
  channel,
}: {
  server?: ScopeSetting | null;
  channel?: ScopeSetting | null;
}): EffectiveNotificationLevel => {
  if (server?.muted) return { level: 'none', muted: true, source: 'server' };
  if (channel?.muted) return { level: 'none', muted: true, source: 'channel' };
  if (channel?.level) return { level: channel.level, muted: false, source: 'channel' };
  if (server?.level) return { level: server.level, muted: false, source: 'server' };
  return { level: DEFAULT_NOTIFICATION_LEVEL, muted: false, source: 'default' };
};

/**
 * Nivel efectivo en un canal, que puede ser un hilo. En un hilo, la preferencia del
 * hilo si el usuario la configuró; si no, la de su canal padre. Después, la regla
 * de siempre (servidor silenciado absoluto). Fuera de un hilo, parent no viene y
 * es resolveNotificationLevel tal cual. La usan el procesador y /effective.
 */
export const resolveChannelNotificationLevel = ({
  server,
  channel,
  parent,
}: {
  server?: ScopeSetting | null;
  channel?: ScopeSetting | null;
  parent?: ScopeSetting | null;
}): EffectiveNotificationLevel =>
  resolveNotificationLevel({ server, channel: channel ?? parent ?? null });

/** Si un mensaje (mención o no) genera notificación destacada y push con ese nivel. */
export const shouldNotify = (level: NotificationLevel, isMention: boolean): boolean =>
  level === 'all' || (level === 'mentions' && isMention);
