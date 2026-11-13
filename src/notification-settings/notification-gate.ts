import type { Logger } from 'pino';

import type { PushEffect, PushNotifier } from '../push/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../realtime/notifier.js';
import type { ChannelVisibility } from '../visibility/channel-visibility.js';

/** Un usuario al que un message.created le puede generar una notificación destacada. */
export interface NotificationCandidate {
  userId: string;
  /** Lo mencionaron (tiene fila nueva en `mentions`). Si no, es por el nivel 'all'. */
  mention: boolean;
  /** Sus preferencias permiten notificar (shouldNotify). Falta la visibilidad. */
  allowed: boolean;
}

/** Lo que la proyección de message.created deja para notificar después del commit. */
export interface PendingNotifications {
  serverId: string;
  channelId: string;
  messageId: string;
  authorId: string;
  createdAt: Date;
  candidates: NotificationCandidate[];
}

/**
 * Decide y publica las notificaciones destacadas de un mensaje, después del commit
 * (ADR 0005). Como RealtimeNotifier y PushNotifier: publish no espera ni tira.
 */
export interface NotificationGate {
  publish(pending: PendingNotifications): void;
  /** Resuelve cuando terminaron las decisiones en curso (apagado ordenado y tests). */
  drain(): Promise<void>;
}

/**
 * Efectos de tiempo real y de push de un mensaje, dado quién puede ver el canal:
 * - a cada mencionado, mention.received SIEMPRE (alimenta el contador de menciones),
 *   con notify = preferencias y visibilidad, y push solo si notify;
 * - a cada candidato por 'all' (sin mención) que puede ver el canal,
 *   channel.notification y push.
 */
export const notificationEffects = (
  pending: PendingNotifications,
  visible: ReadonlySet<string>,
): { effects: RealtimeEffect[]; push: PushEffect[] } => {
  const { serverId, channelId, messageId, authorId, createdAt } = pending;
  const effects: RealtimeEffect[] = [];
  const push: PushEffect[] = [];
  for (const { userId, mention, allowed } of pending.candidates) {
    const notify = allowed && visible.has(userId.toLowerCase());
    if (mention) {
      effects.push({
        type: 'mention.received',
        userId,
        serverId,
        channelId,
        messageId,
        authorId,
        createdAt,
        notify,
      });
      if (notify) push.push({ type: 'mention', userId, serverId, channelId, messageId });
    } else if (notify) {
      effects.push({
        type: 'channel.notification',
        userId,
        serverId,
        channelId,
        messageId,
        authorId,
        createdAt,
      });
      push.push({ type: 'message', userId, serverId, channelId, messageId });
    }
  }
  return { effects, push };
};

export interface NotificationGateOptions {
  visibility: ChannelVisibility;
  realtime: RealtimeNotifier;
  push: PushNotifier;
  logger: Logger;
  /** Como mucho un warn de notificaciones bloqueadas por canal en este intervalo. */
  blockedLogIntervalMs?: number;
  now?: () => number;
}

/** Por defecto, un warn por canal por minuto. */
export const DEFAULT_BLOCKED_LOG_INTERVAL_MS = 60_000;
/** Canales recordados para el límite de logs; pasado esto se olvidan los vencidos. */
const MAX_TRACKED_CHANNELS = 1000;

/**
 * Gate real: pregunta a servers quién ve el canal (solo por los candidatos que sus
 * preferencias dejan notificar) y publica. Si no se sabe (sin SERVERS_SERVICE_URL,
 * servers caído o circuito abierto): nadie recibe destacada ni push, pero los
 * mention.received salen igual (notify: false), y se avisa con un warn limitado por
 * canal para que no pase en silencio sin inundar los logs.
 */
export const createNotificationGate = ({
  visibility,
  realtime,
  push,
  logger,
  blockedLogIntervalMs = DEFAULT_BLOCKED_LOG_INTERVAL_MS,
  now = Date.now,
}: NotificationGateOptions): NotificationGate => {
  const inFlight = new Set<Promise<void>>();
  /** Por canal: cuándo se logueó por última vez y cuántos bloqueos se callaron desde entonces. */
  const blockedLogs = new Map<string, { loggedAt: number; suppressed: number }>();

  const reportBlocked = (pending: PendingNotifications, blockedUsers: number) => {
    const current = now();
    const previous = blockedLogs.get(pending.channelId);
    if (previous && current - previous.loggedAt < blockedLogIntervalMs) {
      previous.suppressed += 1;
      return;
    }
    if (blockedLogs.size >= MAX_TRACKED_CHANNELS) {
      for (const [channelId, entry] of blockedLogs) {
        if (current - entry.loggedAt >= blockedLogIntervalMs) blockedLogs.delete(channelId);
      }
    }
    blockedLogs.set(pending.channelId, { loggedAt: current, suppressed: 0 });
    logger.warn(
      {
        serverId: pending.serverId,
        channelId: pending.channelId,
        messageId: pending.messageId,
        blockedUsers,
        suppressedSinceLastLog: previous?.suppressed ?? 0,
      },
      'notification blocked: channel visibility unknown (fail-closed)',
    );
  };

  const decide = async (pending: PendingNotifications): Promise<void> => {
    const toCheck = pending.candidates.filter((c) => c.allowed).map((c) => c.userId);
    let visible: ReadonlySet<string> = new Set();
    if (toCheck.length > 0) {
      const result = await visibility.visibleUsers(pending.channelId, toCheck);
      if (result) visible = result;
      else reportBlocked(pending, toCheck.length);
    }
    const { effects, push: pushEffects } = notificationEffects(pending, visible);
    if (effects.length > 0) realtime.publish(effects);
    if (pushEffects.length > 0) push.publish(pushEffects);
  };

  return {
    publish: (pending) => {
      if (pending.candidates.length === 0) return;
      const decision = decide(pending)
        .catch((error: unknown) => {
          // Nunca debería pasar (visibility y los notifiers no tiran): se loguea y listo.
          logger.warn(
            { channelId: pending.channelId, messageId: pending.messageId, err: error },
            'notification decision failed',
          );
        })
        .finally(() => inFlight.delete(decision));
      inFlight.add(decision);
    },
    drain: async () => {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
  };
};

/**
 * Sin servers (tests y usos sin visibilidad): todos ven todos los canales y se
 * publica en el acto, en forma sincrónica.
 */
export const immediateNotificationGate = (
  realtime: RealtimeNotifier,
  push: PushNotifier,
): NotificationGate => ({
  publish: (pending) => {
    const everyone = new Set(pending.candidates.map((c) => c.userId.toLowerCase()));
    const { effects, push: pushEffects } = notificationEffects(pending, everyone);
    if (effects.length > 0) realtime.publish(effects);
    if (pushEffects.length > 0) push.publish(pushEffects);
  },
  drain: async () => undefined,
});
