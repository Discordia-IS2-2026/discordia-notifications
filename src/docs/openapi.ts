// Contrato OpenAPI de la API REST (mismo formato que discordia-servers/src/docs/openapi.ts).
// Se sirve en GET /openapi.json y con Swagger UI en GET /docs.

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
      'Estado de lectura ("no leídos") por usuario. La identidad llega en el header x-user-id, que inyecta discordia-gateway a partir del JWT; este servicio no valida el token.',
  },
  servers: [{ url: '/', description: 'Servidor actual' }],
  tags: [{ name: 'Read states' }, { name: 'Salud' }],
  paths: {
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
      UserId: {
        type: 'apiKey',
        in: 'header',
        name: 'x-user-id',
        description:
          'UUID del usuario. En producción lo inyecta discordia-gateway desde el JWT; para probar directo contra el servicio, cualquier UUID.',
      },
    },
    schemas: {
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
