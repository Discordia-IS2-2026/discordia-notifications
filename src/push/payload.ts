// Contrato del payload: docs/contracts/push-notifications.md.

import type { OwnershipTransferKind } from '../read-states/ownership-transfers.js';

/** Lo que un evento ya commiteado le tiene que avisar por push a un usuario. */
export type PushEffect =
  /** Una fila nueva en `mentions` para userId. */
  | { type: 'mention'; userId: string; serverId: string; channelId: string; messageId: string }
  /** Una fila nueva en `direct_inbox` para userId (el destinatario). */
  | { type: 'dm'; userId: string; conversationId: string; messageId: string }
  /** Mensaje nuevo (sin mención) en un canal con nivel 'all' para userId (ADR 0005). */
  | { type: 'message'; userId: string; serverId: string; channelId: string; messageId: string }
  /** Llamada privada entrante para userId (el destinatario). `expiresAt` = cuándo deja de sonar. */
  | { type: 'call'; userId: string; callId: string; conversationId: string; expiresAt: string }
  /**
   * Transferencia de propiedad: 'request' al destinatario (solicitud nueva);
   * 'accepted' | 'rejected' al dueño (el resultado de la suya).
   */
  | {
      type: 'ownership_transfer';
      kind: OwnershipTransferKind;
      userId: string;
      serverId: string;
      transferId: string;
    };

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
    }
  | {
      type: 'ownership_transfer';
      kind: OwnershipTransferKind;
      title: string;
      body: string;
      tag: string;
      url: string;
      serverId: string;
      transferId: string;
      /** Solicitudes entrantes pendientes (kind 'request'); null en los resultados. */
      pendingCount: number | null;
    };

/**
 * `data` de Expo Push: los ids para que la app abra la conversación al tocarla.
 * Sin la `url` (es una ruta de la web) ni textos: el título y el cuerpo van aparte.
 */
export type ExpoPushData =
  | { type: 'mention' | 'message'; serverId: string; channelId: string; messageId: string }
  | { type: 'dm'; conversationId: string; messageId: string }
  | { type: 'call'; callId: string; conversationId: string; expiresAt: string }
  | {
      type: 'ownership_transfer';
      kind: OwnershipTransferKind;
      serverId: string;
      transferId: string;
    };

export const buildExpoPushData = (effect: PushEffect): ExpoPushData => {
  if (effect.type === 'ownership_transfer') {
    const { kind, serverId, transferId } = effect;
    return { type: 'ownership_transfer', kind, serverId, transferId };
  }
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

const OWNERSHIP_RESULT_TEXTS = {
  accepted: {
    title: 'Transferencia aceptada',
    body: 'Aceptaron la transferencia de propiedad de tu servidor',
  },
  rejected: {
    title: 'Transferencia rechazada',
    body: 'Rechazaron la transferencia de propiedad de tu servidor',
  },
} as const;

/**
 * `count` es el conteo actual (después del commit): menciones sin leer del
 * canal o DMs sin leer de la conversación (para 'message', 1 si el canal sigue sin
 * leer; para una transferencia, las solicitudes entrantes pendientes o 1 si el
 * resultado sigue sin leer). Rutas: discordia-web src/routes/AppRoutes.tsx.
 */
export const buildPushPayload = (effect: PushEffect, count: number): PushPayload => {
  if (effect.type === 'ownership_transfer') {
    const { kind, serverId, transferId } = effect;
    // Sin nombres (ni del servidor ni de quien la pide): el push pasa por terceros.
    if (kind === 'request') {
      return {
        type: 'ownership_transfer',
        kind,
        title: 'Transferencia de propiedad',
        body:
          count > 1
            ? `Tenés ${count} solicitudes de transferencia pendientes`
            : 'Te pidieron que aceptes la propiedad de un servidor',
        // Una sola notificación con el total: la nueva reemplaza a la anterior.
        tag: 'ownership:requests',
        url: `/servers/${serverId}?ownershipTransfers=open`,
        serverId,
        transferId,
        pendingCount: count,
      };
    }
    return {
      type: 'ownership_transfer',
      kind,
      ...OWNERSHIP_RESULT_TEXTS[kind],
      tag: `ownership:${transferId}`,
      url: `/servers/${serverId}`,
      serverId,
      transferId,
      pendingCount: null,
    };
  }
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
