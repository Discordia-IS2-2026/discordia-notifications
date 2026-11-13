const incident = { $ref: '#/components/schemas/PlatformIncident' };
const errors = {
  '401': { description: 'JWT ausente, inválido o revocado' },
  '403': { description: 'Requiere rol staff' },
  '503': { description: 'Cassandra no disponible' },
};
const security = [{ UserId: [], PlatformBearer: [] }];
const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
export const platformPaths = {
  '/platform/status': {
    get: {
      summary: 'Estado actual e incidentes activos',
      security,
      responses: {
        '200': {
          description: 'Estado actual',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  status: { type: 'string', enum: ['operational', 'degraded', 'maintenance'] },
                  incidents: { type: 'array', items: incident },
                },
              },
            },
          },
        },
        ...errors,
      },
    },
  },
  '/platform/incidents': {
    get: {
      summary: 'Historial de incidentes (staff)',
      security,
      responses: {
        '200': {
          description: 'Activos y resueltos',
          content: { 'application/json': { schema: { type: 'array', items: incident } } },
        },
        ...errors,
      },
    },
    post: {
      summary: 'Publicar incidente (staff)',
      security,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['title', 'description', 'affectedServices', 'status'],
              properties: {
                title: { type: 'string', minLength: 1, maxLength: 120 },
                description: { type: 'string', minLength: 1, maxLength: 1000 },
                affectedServices: {
                  type: 'array',
                  minItems: 1,
                  items: { type: 'string', minLength: 1 },
                },
                status: { type: 'string', enum: ['degraded', 'maintenance'] },
              },
            },
          },
        },
      },
      responses: {
        '201': {
          description: 'Incidente guardado',
          content: { 'application/json': { schema: incident } },
        },
        '400': { description: 'Datos inválidos' },
        ...errors,
      },
    },
  },
  '/platform/incidents/{id}/resolve': {
    post: {
      summary: 'Resolver incidente (staff)',
      parameters: [id],
      security,
      responses: {
        '200': {
          description: 'Incidente resuelto',
          content: { 'application/json': { schema: incident } },
        },
        '404': { description: 'Incidente activo no encontrado' },
        ...errors,
      },
    },
  },
  '/platform/incidents/{id}': {
    delete: {
      summary: 'Eliminar incidente (staff)',
      parameters: [id],
      security,
      responses: {
        '204': { description: 'Incidente eliminado' },
        '404': { description: 'Incidente no encontrado' },
        ...errors,
      },
    },
  },
};

export const platformSchemas = {
  PlatformIncident: {
    type: 'object',
    required: [
      'id',
      'title',
      'description',
      'affectedServices',
      'status',
      'createdAt',
      'resolvedAt',
      'resolvedBy',
    ],
    properties: {
      id: { type: 'string', format: 'uuid' },
      title: { type: 'string' },
      description: { type: 'string' },
      affectedServices: { type: 'array', items: { type: 'string' } },
      status: { type: 'string', enum: ['degraded', 'maintenance'] },
      createdAt: { type: 'string', format: 'date-time' },
      resolvedAt: { type: 'string', format: 'date-time', nullable: true },
      resolvedBy: { type: 'string', format: 'uuid', nullable: true },
    },
  },
};
