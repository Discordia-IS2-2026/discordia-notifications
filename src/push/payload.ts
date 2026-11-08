// Contrato del payload: docs/contracts/push-notifications.md.

/** Lo que un evento ya commiteado le tiene que avisar por push a un usuario. */
export type PushEffect =
  /** Una fila nueva en `mentions` para userId. */
  | { type: 'mention'; userId: string; serverId: string; channelId: string; messageId: string }
  /** Una fila nueva en `direct_inbox` para userId (el destinatario). */
  | { type: 'dm'; userId: string; conversationId: string; messageId: string }
  /** Mensaje nuevo (sin mención) en un canal con nivel 'all' para userId (ADR 0005). */
  | { type: 'message'; userId: string; serverId: string; channelId: string; messageId: string }
  /** Llamada privada entrante para userId (el destinatario). `expiresAt` = cuándo deja de sonar. */
  | { type: 'call'; userId: string; callId: string; conversationId: string; expiresAt: string };

/**
 * Lo que recibe el Service Worker. Sin contenido de mensajes ni nombres: solo
 * textos genéricos e ids. `tag` agrupa por canal o conversación (una
 * notificación nueva reemplaza a la anterior) y `url` es la ruta del front.
 */
export type PushPayload =
  | {
      type: 'mention';
      title: string;
      body: string;
      tag: string;
      url: string;
      serverId: string;
      channelId: string;
      messageId: string;
      mentionCount: number;
    }
  | {
      type: 'dm';
      title: string;
      body: string;
      tag: string;
      url: string;
      conversationId: string;
      messageId: string;
      unreadCount: number;
    }
  | {
      type: 'message';
      title: string;
      body: string;
      tag: string;
      url: string;
      serverId: string;
      channelId: string;
      messageId: string;
    }
  | {
      type: 'call';
      title: string;
      body: string;
      tag: string;
      url: string;
      callId: string;
      conversationId: string;
      expiresAt: string;
    };

/**
 * `data` de Expo Push: los ids para que la app abra la conversación al tocarla.
 * Sin la `url` (es una ruta de la web) ni textos: el título y el cuerpo van aparte.
 */
export type ExpoPushData =
  | { type: 'mention' | 'message'; serverId: string; channelId: string; messageId: string }
  | { type: 'dm'; conversationId: string; messageId: string }
  | { type: 'call'; callId: string; conversationId: string; expiresAt: string };

export const buildExpoPushData = (effect: PushEffect): ExpoPushData => {
  if (effect.type === 'call') {
    return {
      type: 'call',
      callId: effect.callId,
      conversationId: effect.conversationId,
      expiresAt: effect.expiresAt,
    };
  }
  if (effect.type === 'dm') {
    return { type: 'dm', conversationId: effect.conversationId, messageId: effect.messageId };
  }
  return {
    type: effect.type,
    serverId: effect.serverId,
    channelId: effect.channelId,
    messageId: effect.messageId,
  };
};

/**
 * `count` es el conteo actual (después del commit): menciones sin leer del
 * canal o DMs sin leer de la conversación (para 'message', 1 si el canal sigue sin
 * leer). Rutas: discordia-web src/routes/AppRoutes.tsx.
 */
export const buildPushPayload = (effect: PushEffect, count: number): PushPayload => {
  if (effect.type === 'call') {
    const { callId, conversationId, expiresAt } = effect;
    // Sin el nombre de quien llama (ADR 0003, punto 4): el push pasa por terceros y se ve
    // en la pantalla bloqueada. La app muestra el nombre al abrir la conversación.
    return {
      type: 'call',
      title: 'Llamada entrante',
      body: 'Te están llamando por un chat directo',
      tag: `call:${callId}`,
      url: `/messages/${conversationId}`,
      callId,
      conversationId,
      expiresAt,
    };
  }
  if (effect.type === 'message') {
    const { serverId, channelId, messageId } = effect;
    return {
      type: 'message',
      title: 'Mensajes nuevos',
      body: 'Hay mensajes nuevos en un canal',
      tag: `channel:${channelId}`,
      url: `/servers/${serverId}/channels/${channelId}`,
      serverId,
      channelId,
      messageId,
    };
  }
  if (effect.type === 'mention') {
    const { serverId, channelId, messageId } = effect;
    return {
      type: 'mention',
      title: 'Nueva mención',
      body:
        count > 1 ? `Tenés ${count} menciones sin leer en un canal` : 'Te mencionaron en un canal',
      tag: `mention:${channelId}`,
      url: `/servers/${serverId}/channels/${channelId}`,
      serverId,
      channelId,
      messageId,
      mentionCount: count,
    };
  }
  const { conversationId, messageId } = effect;
  return {
    type: 'dm',
    title: 'Nuevo mensaje directo',
    body:
      count === 1
        ? 'Tenés 1 mensaje directo sin leer'
        : `Tenés ${count} mensajes directos sin leer`,
    tag: `dm:${conversationId}`,
    url: `/messages/${conversationId}`,
    conversationId,
    messageId,
    unreadCount: count,
  };
};
