// Contrato OpenAPI de la API REST (mismo formato que discordia-servers/src/docs/openapi.ts).
// Se sirve en GET /openapi.json y con Swagger UI en GET /docs.

import { platformPaths, platformSchemas } from '../platform/openapi.js';

const errorResponse = (description: string) => ({
  description,
  content: {
    'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
  },
});

const methodNotAllowed = (allowed: string) => ({
  ...errorResponse('Método no permitido'),
  headers: { Allow: { schema: { type: 'string', enum: [allowed] } } },
});

const channelIdParameter = {
  name: 'channelId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

const conversationIdParameter = {
  name: 'conversationId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

const timeuuidExample = '581d3c50-bccb-11f1-8de9-0242ac120002';

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Discordia Notifications API',
    version: '0.1.0',
    description:
      'Estado de lectura, suscripciones de notificaciones e incidentes de plataforma. La identidad llega en x-user-id desde el gateway. El módulo /platform valida además el JWT original y el rol staff para las operaciones administrativas.',
  },
  servers: [{ url: '/', description: 'Servidor actual' }],
  tags: [
    { name: 'Read states' },
    { name: 'Push' },
    { name: 'Notification settings' },
    { name: 'Salud' },
  ],
  paths: {
    ...platformPaths,
    '/read-states': {
      get: {
        tags: ['Read states'],
        operationId: 'listUnreadChannels',
        summary:
          'Listar los canales sin leer del usuario, agrupados por servidor, y sus conversaciones de DM sin leer',
        description:
          'Un canal está sin leer si su último mensaje es posterior al mayor entre el último ack del canal, el último ack-all y la fecha en que el usuario entró al servidor. Solo incluye servidores con membresía abierta y no borrados, y canales no borrados con servidor y actividad conocidos. Cada canal trae mentionCount: las menciones al usuario posteriores a ese mismo punto de lectura (una mención está leída cuando el punto de lectura la alcanza). Servidores ordenados por serverId; canales por último mensaje, más reciente primero. `directs` trae las conversaciones de mensajes directos con DMs recibidos posteriores al mayor entre el último ack de la conversación y el último ack-all (no hay fecha de ingreso), con unreadCount; de la más reciente a la más vieja.',
        security: [{ UserId: [] }],
        responses: {
          '200': {
            description: 'Canales sin leer ({ "servers": [] } si no hay ninguno)',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/UnreadChannels' } },
            },
          },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/{channelId}/ack': {
      post: {
        tags: ['Read states'],
        operationId: 'ackChannel',
        summary: 'Marcar un canal como leído hasta un mensaje',
        description:
          'Mueve el señalador del canal hasta el timestamp embebido en lastMessageId (timeuuid de discordia-messaging), no hasta el reloj del cliente. Un timestamp futuro se recorta a la hora actual. El señalador nunca retrocede: un ack con un mensaje más viejo que el ya guardado no cambia nada. No verifica membresía: solo modifica el señalador del propio usuario. Después del 204 emite `read_state.updated` `{ channelId, lastReadAt, mentionCount }` (valor guardado y menciones que siguen sin leer en el canal) a los sockets del usuario (docs/contracts/socket-events.md).',
        security: [{ UserId: [] }],
        parameters: [channelIdParameter],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/AckReadState' },
              example: { lastMessageId: timeuuidExample },
            },
          },
        },
        responses: {
          '204': { description: 'Señalador actualizado (o ya estaba más adelante)' },
          '400': errorResponse(
            'channelId no es un UUID, JSON inválido o lastMessageId no es un UUID versión 1',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/directs/{conversationId}/ack': {
      post: {
        tags: ['Read states'],
        operationId: 'ackDirectConversation',
        summary: 'Marcar una conversación de DM como leída hasta un mensaje',
        description:
          'Igual que el ack de canal: mueve el punto de lectura de la conversación hasta el timestamp embebido en lastMessageId (timeuuid), recortado a la hora actual, y nunca retrocede. Solo para participantes de la conversación: si no lo es (o la conversación no existe en este servicio), 404. Después del 204 emite `dm_read_state.updated` `{ conversationId, lastReadAt, unreadCount }` (valor guardado y DMs que siguen sin leer) a los sockets del usuario (docs/contracts/socket-events.md).',
        security: [{ UserId: [] }],
        parameters: [conversationIdParameter],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/AckReadState' },
              example: { lastMessageId: timeuuidExample },
            },
          },
        },
        responses: {
          '204': { description: 'Punto de lectura actualizado (o ya estaba más adelante)' },
          '400': errorResponse(
            'conversationId no es un UUID, JSON inválido o lastMessageId no es un UUID versión 1',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '404': errorResponse('El usuario no es participante de la conversación'),
          '405': methodNotAllowed('POST'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/history': {
      get: {
        tags: ['Read states'],
        operationId: 'listNotificationHistory',
        summary:
          'Centro de notificaciones: menciones y DMs recibidos en los últimos días (y avisos de transferencia, si se piden)',
        description:
          'Menciones al usuario y DMs que recibió en los últimos NOTIFICATION_HISTORY_DAYS días (30 por defecto), del más nuevo al más viejo (createdAt, luego type y messageId, siempre descendentes: un empate se resuelve igual en cada página). Solo menciones de canales vivos de servidores con membresía activa y DMs de conversaciones de las que es participante. `read` usa el mismo punto de lectura que los no leídos (ack del canal o de la conversación, ack-all y fecha de ingreso al servidor). Nunca trae contenido de mensajes. Paginado por cursor: `nextCursor` es null en la última página.',
        security: [{ UserId: [] }],
        parameters: [
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
          {
            name: 'cursor',
            in: 'query',
            required: false,
            description: '`nextCursor` de la página anterior (opaco).',
            schema: { type: 'string', pattern: '^[A-Za-z0-9_-]+$' },
          },
          {
            name: 'types',
            in: 'query',
            required: false,
            description:
              'Tipos de ítem, separados por comas y sin repetir: `mention`, `dm` y `ownership`. Sin él: `mention,dm` (el historial de siempre). Los avisos de transferencia de propiedad (`ownership`) solo vienen si se piden, p. ej. `types=mention,dm,ownership`. Mandar el mismo valor en todas las páginas.',
            schema: { type: 'string', example: 'mention,dm,ownership' },
          },
        ],
        responses: {
          '200': {
            description:
              'Una página del historial ({ "items": [], "nextCursor": null } si no hay nada)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/NotificationHistory' },
              },
            },
          },
          '400': errorResponse('limit fuera de 1..50, cursor inválido o types inválido'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/ownership-transfers': {
      get: {
        tags: ['Read states'],
        operationId: 'getOwnershipTransferReadState',
        summary: 'Avisos de transferencia de propiedad sin leer (punto de la campana)',
        description:
          'Cuenta los avisos de transferencia de propiedad sin leer: solicitudes al usuario que siguen pendientes y resultados (aceptada o rechazada) de las que él pidió. Un aviso está leído si se marcó con `POST /read-states/ownership-transfers/ack`, si es anterior al último ack-all o si es una solicitud ya resuelta. No cuenta servidores borrados ni suspendidos. No suma al contador de menciones. Para la corona (solicitudes pendientes) la fuente es `GET /ownership-transfers/me` de servers.',
        security: [{ UserId: [] }],
        responses: {
          '200': {
            description: 'Cantidad de avisos sin leer',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['unreadCount'],
                  properties: { unreadCount: { type: 'integer', minimum: 0 } },
                },
              },
            },
          },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/ownership-transfers/ack': {
      post: {
        tags: ['Read states'],
        operationId: 'ackOwnershipTransfers',
        summary: 'Marcar leídos los avisos de transferencia de propiedad',
        description:
          'Marca leídos todos los avisos de transferencia del usuario hasta ahora (al abrir la campana). No cambia el estado de ninguna transferencia: una solicitud pendiente sigue pendiente. No requiere cuerpo. Después del 204 emite `ownership_transfer.read_state` `{ unreadCount }` a los sockets del usuario.',
        security: [{ UserId: [] }],
        responses: {
          '204': { description: 'Avisos marcados como leídos' },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/read-states/ack-all': {
      post: {
        tags: ['Read states'],
        operationId: 'ackAllChannels',
        summary: 'Marcar todos los canales y DMs como leídos',
        description:
          'Registra "leído todo" hasta la hora actual para todos los servidores del usuario. Los mensajes posteriores vuelven a contar como sin leer. No requiere cuerpo. Después del 204 emite `read_state.updated` `{ readAllAt }` (valor guardado) a los sockets del usuario: implica que todas las menciones hasta readAllAt quedan leídas. También deja leídos todos los DMs hasta readAllAt.',
        security: [{ UserId: [] }],
        responses: {
          '204': { description: 'Todo marcado como leído' },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/push/vapid-public-key': {
      get: {
        tags: ['Push'],
        operationId: 'getVapidPublicKey',
        summary: 'Obtener la clave pública VAPID para suscribirse a Web Push',
        description:
          'La clave para `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` del Service Worker. 404 si el push está deshabilitado en este entorno (faltan las VAPID_*).',
        security: [{ UserId: [] }],
        responses: {
          '200': {
            description: 'Clave pública (base64url)',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/VapidPublicKey' } },
            },
          },
          '401': errorResponse('x-user-id ausente o inválido'),
          '404': errorResponse('Push deshabilitado'),
          '405': methodNotAllowed('GET'),
        },
      },
    },
    '/push/subscriptions': {
      post: {
        tags: ['Push'],
        operationId: 'savePushSubscription',
        summary: 'Registrar la suscripción push de este navegador',
        description:
          'Upsert por endpoint, con el cuerpo de `PushSubscription.toJSON()` (expirationTime se ignora). Si el endpoint ya estaba registrado por otro usuario (otra sesión en el mismo navegador), pasa al usuario actual con las claves nuevas. El endpoint tiene que ser una URL https con nombre de host (no IPs ni localhost). Guarda el User-Agent del request. Las suscripciones que el push service da por vencidas (404/410) se borran solas.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PushSubscription' },
              example: {
                endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def',
                expirationTime: null,
                keys: {
                  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ',
                  auth: 'tBHItJI5svbpez7KI4CCXg',
                },
              },
            },
          },
        },
        responses: {
          '204': { description: 'Suscripción guardada (nueva o actualizada)' },
          '400': errorResponse(
            'JSON inválido, campos de más, endpoint no https o claves inválidas',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
      delete: {
        tags: ['Push'],
        operationId: 'deletePushSubscription',
        summary: 'Dar de baja la suscripción push de este navegador',
        description:
          'Borra la suscripción solo si es del usuario. Idempotente: 204 también si no existía o era de otro usuario.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PushUnsubscription' },
              example: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def' },
            },
          },
        },
        responses: {
          '204': { description: 'Suscripción borrada (o no había nada que borrar)' },
          '400': errorResponse('JSON inválido o cuerpo distinto de { endpoint }'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/push/devices': {
      post: {
        tags: ['Push'],
        operationId: 'savePushDevice',
        summary: 'Registrar el dispositivo mobile (Expo Push) de esta sesión',
        description:
          'Upsert por token: si el token ya estaba registrado por otro usuario (otra sesión en el mismo dispositivo), pasa al usuario actual. El token es el de `getExpoPushTokenAsync` (`ExponentPushToken[...]`). Guarda el User-Agent del request. No depende de VAPID. Los dispositivos que Expo da por no registrados (`DeviceNotRegistered`, en el ticket o en el receipt) se borran solos.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PushDevice' },
              example: { token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'android' },
            },
          },
        },
        responses: {
          '204': { description: 'Dispositivo guardado (nuevo o actualizado)' },
          '400': errorResponse(
            'JSON inválido, campos de más, token que no es ExponentPushToken[...] o platform inválida',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
      delete: {
        tags: ['Push'],
        operationId: 'deletePushDevice',
        summary: 'Dar de baja el dispositivo mobile (al cerrar sesión)',
        description:
          'Borra el dispositivo solo si es del usuario. Idempotente: 204 también si no existía o era de otro usuario.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PushDeviceRemoval' },
              example: { token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]' },
            },
          },
        },
        responses: {
          '204': { description: 'Dispositivo borrado (o no había nada que borrar)' },
          '400': errorResponse('JSON inválido o cuerpo distinto de { token }'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('POST, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/push/preferences': {
      get: {
        tags: ['Push'],
        operationId: 'getPushPreferences',
        summary: 'Ver si el usuario recibe notificaciones push',
        description: 'true por defecto. No afecta los no leídos ni los eventos de Socket.IO.',
        security: [{ UserId: [] }],
        responses: {
          '200': {
            description: 'Preferencia actual',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/PushPreferences' } },
            },
          },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET, PUT'),
          '500': errorResponse('Error interno'),
        },
      },
      put: {
        tags: ['Push'],
        operationId: 'setPushPreferences',
        summary: 'Activar o desactivar las notificaciones push',
        description:
          'Con enabled = false no se manda ningún push a ningún navegador ni dispositivo mobile del usuario (las suscripciones se conservan); los indicadores dentro de la app siguen igual. Responde con el valor guardado.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PushPreferences' },
              example: { enabled: false },
            },
          },
        },
        responses: {
          '200': {
            description: 'Preferencia guardada',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/PushPreferences' } },
            },
          },
          '400': errorResponse('JSON inválido o cuerpo distinto de { enabled: boolean }'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET, PUT'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/notification-settings': {
      get: {
        tags: ['Notification settings'],
        operationId: 'listNotificationSettings',
        summary: 'Listar las preferencias de notificación del usuario',
        description:
          'Solo las que el usuario configuró (lo que no está usa el default o hereda). Cada usuario ve únicamente las suyas.',
        security: [{ UserId: [] }],
        responses: {
          '200': {
            description: 'Preferencias por servidor y por canal',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/NotificationSettings' } },
            },
          },
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('GET'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/notification-settings/effective': {
      get: {
        tags: ['Notification settings'],
        operationId: 'getEffectiveNotificationLevel',
        summary: 'Nivel efectivo de notificación de un servidor o canal',
        description:
          'Servidor silenciado: none (absoluto). Si no: canal silenciado → none; si no, el nivel del canal, el del servidor o el default (mentions), en ese orden. En un hilo (con parentChannelId), la preferencia del hilo si existe; si no, la de su canal padre (source: channel). source dice de dónde salió. Requiere ser miembro activo del servidor.',
        security: [{ UserId: [] }],
        parameters: [
          {
            name: 'serverId',
            in: 'query',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'channelId',
            in: 'query',
            required: false,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'parentChannelId',
            in: 'query',
            required: false,
            description:
              'Si channelId es un hilo: su canal padre, cuyas preferencias aplican cuando el hilo no tiene las suyas. Requiere channelId.',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Nivel efectivo',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EffectiveNotificationLevel' },
              },
            },
          },
          '400': errorResponse('serverId, channelId o parentChannelId inválidos'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '404': errorResponse('No es miembro activo del servidor'),
          '405': methodNotAllowed('GET'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/notification-settings/servers/{serverId}': {
      parameters: [
        {
          name: 'serverId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
      ],
      put: {
        tags: ['Notification settings'],
        operationId: 'saveServerNotificationSetting',
        summary: 'Configurar nivel y silenciado de un servidor',
        description:
          'Reemplaza la preferencia del servidor. muted = true silencia todos sus canales (absoluto, aunque un canal tenga su propio nivel). level null hereda el default. level null y muted false borra la preferencia. No cambia los no leídos ni el contador de menciones. Requiere ser miembro activo. Emite notification_settings.updated.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/NotificationSettingInput' },
              example: { level: 'mentions', muted: true },
            },
          },
        },
        responses: {
          '200': {
            description: 'Preferencia guardada (o borrada si quedó sin configurar)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ServerNotificationSetting' },
              },
            },
          },
          '400': errorResponse(
            'serverId inválido, JSON inválido o cuerpo distinto de { level, muted }',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '404': errorResponse('No es miembro activo del servidor'),
          '405': methodNotAllowed('PUT, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
      delete: {
        tags: ['Notification settings'],
        operationId: 'deleteServerNotificationSetting',
        summary: 'Volver al default en un servidor',
        description:
          'Borra la preferencia propia. Idempotente. Emite notification_settings.updated.',
        security: [{ UserId: [] }],
        responses: {
          '204': { description: 'Preferencia borrada (o no había)' },
          '400': errorResponse('serverId inválido'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('PUT, DELETE'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/notification-settings/channels/{channelId}': {
      parameters: [
        {
          name: 'channelId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
      ],
      put: {
        tags: ['Notification settings'],
        operationId: 'saveChannelNotificationSetting',
        summary: 'Configurar nivel y silenciado de un canal',
        description:
          'Reemplaza la preferencia del canal, con su serverId. Gana sobre la del servidor (salvo que el servidor esté silenciado). level null hereda del servidor. level null y muted false borra la preferencia. Requiere ser miembro activo del servidor; si el canal ya es conocido, tiene que ser de ese servidor y no estar borrado. Emite notification_settings.updated.',
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ChannelNotificationSettingInput' },
              example: {
                serverId: '8d0b6dd4-1d53-425c-8cbc-12a416ae8b68',
                level: 'all',
                muted: false,
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Preferencia guardada (o borrada si quedó sin configurar)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ChannelNotificationSetting' },
              },
            },
          },
          '400': errorResponse(
            'channelId inválido, JSON inválido o cuerpo distinto de { serverId, level, muted }',
          ),
          '401': errorResponse('x-user-id ausente o inválido'),
          '404': errorResponse(
            'No es miembro activo del servidor, o el canal es de otro servidor o está borrado',
          ),
          '405': methodNotAllowed('PUT, DELETE'),
          '413': errorResponse('Cuerpo mayor a 16 KiB'),
          '415': errorResponse('Content-Type debe ser application/json'),
          '500': errorResponse('Error interno'),
        },
      },
      delete: {
        tags: ['Notification settings'],
        operationId: 'deleteChannelNotificationSetting',
        summary: 'Volver a heredar del servidor en un canal',
        description:
          'Borra la preferencia propia. Idempotente. Emite notification_settings.updated si existía.',
        security: [{ UserId: [] }],
        responses: {
          '204': { description: 'Preferencia borrada (o no había)' },
          '400': errorResponse('channelId inválido'),
          '401': errorResponse('x-user-id ausente o inválido'),
          '405': methodNotAllowed('PUT, DELETE'),
          '500': errorResponse('Error interno'),
        },
      },
    },
    '/livez': {
      get: {
        tags: ['Salud'],
        operationId: 'liveness',
        summary: 'Comprobar que el proceso responde (no consulta dependencias)',
        security: [],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: { status: { type: 'string', enum: ['ok'] } },
                },
              },
            },
          },
        },
      },
    },
    '/readyz': {
      get: {
        tags: ['Salud'],
        operationId: 'readiness',
        summary: 'Comprobar PostgreSQL, RabbitMQ y Redis',
        security: [],
        responses: {
          '200': {
            description: 'ready',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } },
          },
          '503': {
            description: 'not ready: indica qué dependencia falla',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      PlatformBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Token validado nuevamente por el módulo de incidentes.',
      },
      UserId: {
        type: 'apiKey',
        in: 'header',
        name: 'x-user-id',
        description:
          'UUID del usuario. En producción lo inyecta discordia-gateway desde el JWT; para probar directo contra el servicio, cualquier UUID.',
      },
    },
    schemas: {
      ...platformSchemas,
      UnreadChannels: {
        type: 'object',
        additionalProperties: false,
        required: ['servers', 'directs'],
        properties: {
          servers: { type: 'array', items: { $ref: '#/components/schemas/UnreadServer' } },
          directs: { type: 'array', items: { $ref: '#/components/schemas/UnreadDirect' } },
        },
      },
      UnreadDirect: {
        type: 'object',
        additionalProperties: false,
        required: ['conversationId', 'lastMessageAt', 'unreadCount'],
        properties: {
          conversationId: { type: 'string', format: 'uuid' },
          lastMessageAt: {
            type: 'string',
            format: 'date-time',
            description: 'Último mensaje de la conversación (de cualquiera de los dos)',
          },
          unreadCount: {
            type: 'integer',
            minimum: 1,
            description: 'DMs recibidos posteriores al punto de lectura',
          },
        },
      },
      NotificationHistory: {
        type: 'object',
        additionalProperties: false,
        required: ['items', 'nextCursor'],
        properties: {
          items: {
            type: 'array',
            items: {
              oneOf: [
                { $ref: '#/components/schemas/MentionHistoryItem' },
                { $ref: '#/components/schemas/DirectHistoryItem' },
                { $ref: '#/components/schemas/OwnershipTransferHistoryItem' },
              ],
              discriminator: { propertyName: 'type' },
            },
          },
          nextCursor: {
            type: 'string',
            nullable: true,
            description: 'Para pedir la página siguiente; null si no hay más.',
          },
        },
      },
      MentionHistoryItem: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'type',
          'createdAt',
          'read',
          'serverId',
          'channelId',
          'messageId',
          'authorId',
        ],
        properties: {
          id: { type: 'string', example: 'mention:581d3c50-bccb-11f1-8de9-0242ac120002' },
          type: { type: 'string', enum: ['mention'] },
          createdAt: { type: 'string', format: 'date-time' },
          read: { type: 'boolean' },
          serverId: { type: 'string', format: 'uuid' },
          channelId: { type: 'string', format: 'uuid' },
          messageId: { type: 'string', format: 'uuid', description: 'timeuuid del mensaje' },
          authorId: { type: 'string', format: 'uuid' },
        },
      },
      DirectHistoryItem: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'type', 'createdAt', 'read', 'conversationId', 'messageId', 'senderId'],
        properties: {
          id: { type: 'string', example: 'dm:581d3c50-bccb-11f1-8de9-0242ac120002' },
          type: { type: 'string', enum: ['dm'] },
          createdAt: { type: 'string', format: 'date-time' },
          read: { type: 'boolean' },
          conversationId: { type: 'string', format: 'uuid' },
          messageId: { type: 'string', format: 'uuid', description: 'timeuuid del mensaje' },
          senderId: { type: 'string', format: 'uuid' },
        },
      },
      OwnershipTransferHistoryItem: {
        type: 'object',
        additionalProperties: false,
        description: 'Solo con `types` que incluya `ownership`.',
        required: [
          'id',
          'type',
          'kind',
          'createdAt',
          'read',
          'serverId',
          'transferId',
          'actorId',
          'status',
          'resolvedAt',
        ],
        properties: {
          id: { type: 'string', example: 'ownership:7a1c2c1e-6b1f-4c47-9d0c-1f2b3c4d5e6f' },
          type: { type: 'string', enum: ['ownership'] },
          kind: {
            type: 'string',
            enum: ['request', 'accepted', 'rejected'],
            description:
              '`request`: le pidieron al usuario que acepte la propiedad. `accepted` / `rejected`: el resultado de una que él pidió.',
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            description: 'Cuándo se pidió (`request`) o se resolvió (resultados).',
          },
          read: { type: 'boolean' },
          serverId: { type: 'string', format: 'uuid' },
          transferId: { type: 'string', format: 'uuid' },
          actorId: {
            type: 'string',
            format: 'uuid',
            description: '`request`: el dueño que la pidió. Resultados: el destinatario.',
          },
          status: { type: 'string', enum: ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'] },
          resolvedAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      UnreadServer: {
        type: 'object',
        additionalProperties: false,
        required: ['serverId', 'channels'],
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          channels: {
            type: 'array',
            minItems: 1,
            items: { $ref: '#/components/schemas/UnreadChannel' },
          },
        },
      },
      UnreadChannel: {
        type: 'object',
        additionalProperties: false,
        required: ['channelId', 'lastMessageId', 'lastMessageAt', 'mentionCount'],
        properties: {
          channelId: { type: 'string', format: 'uuid' },
          lastMessageId: {
            type: 'string',
            format: 'uuid',
            description: 'timeuuid del último mensaje (discordia-messaging)',
          },
          lastMessageAt: { type: 'string', format: 'date-time' },
          mentionCount: {
            type: 'integer',
            minimum: 0,
            description:
              'Menciones al usuario en el canal posteriores a su punto de lectura (el mismo que define si el canal está sin leer).',
          },
        },
      },
      AckReadState: {
        type: 'object',
        additionalProperties: false,
        required: ['lastMessageId'],
        properties: {
          lastMessageId: {
            type: 'string',
            format: 'uuid',
            pattern:
              '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-1[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
            description: 'Último mensaje visto en el canal: UUID versión 1 (timeuuid).',
          },
        },
      },
      VapidPublicKey: {
        type: 'object',
        additionalProperties: false,
        required: ['publicKey'],
        properties: {
          publicKey: { type: 'string', description: 'Clave pública VAPID (base64url)' },
        },
      },
      PushSubscription: {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint', 'keys'],
        properties: {
          endpoint: {
            type: 'string',
            format: 'uri',
            maxLength: 2048,
            description: 'URL https del push service (FCM, Mozilla, Apple, WNS…)',
          },
          expirationTime: { type: 'number', nullable: true, description: 'Se ignora' },
          keys: {
            type: 'object',
            additionalProperties: false,
            required: ['p256dh', 'auth'],
            properties: {
              p256dh: { type: 'string', pattern: '^[A-Za-z0-9_-]+={0,2}$', maxLength: 256 },
              auth: { type: 'string', pattern: '^[A-Za-z0-9_-]+={0,2}$', maxLength: 256 },
            },
          },
        },
      },
      PushUnsubscription: {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint'],
        properties: { endpoint: { type: 'string', maxLength: 2048 } },
      },
      PushDevice: {
        type: 'object',
        additionalProperties: false,
        required: ['token', 'platform'],
        properties: {
          token: {
            type: 'string',
            maxLength: 256,
            pattern: '^Expo(nent)?PushToken\\[.+\\]$',
            description: 'Token de Expo Push del dispositivo (`getExpoPushTokenAsync`)',
          },
          platform: { type: 'string', enum: ['android', 'ios'] },
        },
      },
      PushDeviceRemoval: {
        type: 'object',
        additionalProperties: false,
        required: ['token'],
        properties: {
          token: { type: 'string', maxLength: 256, pattern: '^Expo(nent)?PushToken\\[.+\\]$' },
        },
      },
      NotificationLevel: {
        type: 'string',
        nullable: true,
        enum: ['all', 'mentions', 'none', null],
        description:
          'all: todo mensaje; mentions: solo menciones (default); none: nada. null: heredar.',
      },
      NotificationSettingInput: {
        type: 'object',
        additionalProperties: false,
        required: ['level', 'muted'],
        properties: {
          level: { $ref: '#/components/schemas/NotificationLevel' },
          muted: { type: 'boolean' },
        },
      },
      ChannelNotificationSettingInput: {
        type: 'object',
        additionalProperties: false,
        required: ['serverId', 'level', 'muted'],
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          level: { $ref: '#/components/schemas/NotificationLevel' },
          muted: { type: 'boolean' },
        },
      },
      ServerNotificationSetting: {
        type: 'object',
        required: ['serverId', 'level', 'muted'],
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          level: { $ref: '#/components/schemas/NotificationLevel' },
          muted: { type: 'boolean' },
        },
      },
      ChannelNotificationSetting: {
        type: 'object',
        required: ['serverId', 'channelId', 'level', 'muted'],
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          channelId: { type: 'string', format: 'uuid' },
          level: { $ref: '#/components/schemas/NotificationLevel' },
          muted: { type: 'boolean' },
        },
      },
      NotificationSettings: {
        type: 'object',
        required: ['servers', 'channels'],
        properties: {
          servers: {
            type: 'array',
            items: { $ref: '#/components/schemas/ServerNotificationSetting' },
          },
          channels: {
            type: 'array',
            items: { $ref: '#/components/schemas/ChannelNotificationSetting' },
          },
        },
      },
      EffectiveNotificationLevel: {
        type: 'object',
        required: ['serverId', 'channelId', 'level', 'muted', 'source'],
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          channelId: { type: 'string', format: 'uuid', nullable: true },
          level: { type: 'string', enum: ['all', 'mentions', 'none'] },
          muted: { type: 'boolean', description: 'true si el nivel sale de un silenciado' },
          source: { type: 'string', enum: ['channel', 'server', 'default'] },
        },
      },
      PushPreferences: {
        type: 'object',
        additionalProperties: false,
        required: ['enabled'],
        properties: { enabled: { type: 'boolean' } },
      },
      Readiness: {
        type: 'object',
        required: ['status', 'checks'],
        properties: {
          status: { type: 'string', enum: ['ready', 'not ready'] },
          checks: {
            type: 'object',
            additionalProperties: { type: 'string', enum: ['ok', 'unavailable'] },
          },
        },
      },
      ProblemDetails: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'status', 'detail', 'instance'],
        properties: {
          type: { type: 'string', enum: ['about:blank'] },
          title: { type: 'string', description: 'Frase estándar del status HTTP.' },
          status: { type: 'integer', minimum: 400, maximum: 599 },
          detail: { type: 'string', description: 'Detalle seguro y específico del error.' },
          instance: {
            type: 'string',
            description: 'Pathname de la solicitud, sin query string.',
          },
        },
      },
    },
  },
};
