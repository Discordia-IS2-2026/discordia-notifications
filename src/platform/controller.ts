import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import {
  BadRequestError,
  HttpError,
  MethodNotAllowedError,
  NotFoundError,
  UnauthorizedError,
} from '../http/errors.js';
import { getUserId, isUuid } from '../http/identity.js';
import { readJson, sendJson } from '../http/json.js';
import { loggerFor } from '../logging/logger.js';
import type { IncidentRepository, PlatformIncident, PlatformStatus } from './types.js';

const inputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1000),
  affectedServices: z.array(z.string().trim().min(1)).min(1),
  status: z.enum(['degraded', 'maintenance']),
});

export interface PlatformDependencies {
  repository: IncidentRepository;
  jwtSecret: string;
  isTokenRevoked: (userId: string, issuedAt: number | undefined) => Promise<boolean>;
}

export class PlatformController {
  constructor(private readonly dependencies: PlatformDependencies) {}

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const statusRoute = /^\/platform\/status\/?$/.test(path);
    const listRoute = /^\/platform\/incidents\/?$/.test(path);
    const resolve = /^\/platform\/incidents\/([^/]+)\/resolve\/?$/.exec(path);
    const remove = /^\/platform\/incidents\/([^/]+)\/?$/.exec(path);
    if (!statusRoute && !listRoute && !resolve && !remove) return false;
    const methods = statusRoute
      ? ['GET']
      : listRoute
        ? ['GET', 'POST']
        : resolve
          ? ['POST']
          : ['DELETE'];
    if (!methods.includes(req.method ?? '')) throw new MethodNotAllowedError(methods);
    const id = resolve?.[1] ?? remove?.[1];
    if (id && !isUuid(id)) throw new BadRequestError('invalid incident id');
    const userId = getUserId(req.headers);
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedError('Token no provisto');
    let identity: jwt.JwtPayload;
    try {
      const decoded = jwt.verify(authorization.slice(7), this.dependencies.jwtSecret);
      if (typeof decoded === 'string' || decoded.type !== 'access' || decoded.sub !== userId)
        throw new Error('invalid token');
      identity = decoded;
    } catch {
      throw new UnauthorizedError('Token inválido o expirado');
    }
    if (await this.dependencies.isTokenRevoked(userId, identity.iat))
      throw new UnauthorizedError('Token revocado');
    if (!statusRoute && identity.rol !== 'staff') throw new HttpError(403, 'Requiere rol de staff');

    const repository = this.dependencies.repository;
    try {
      if (statusRoute || (listRoute && req.method === 'GET')) {
        const incidents = await repository.listIncidents();
        if (!statusRoute) {
          sendJson(res, 200, incidents);
          return true;
        }
        const active = incidents.filter((incident) => !incident.resolvedAt);
        const status: PlatformStatus = active.some((incident) => incident.status === 'maintenance')
          ? 'maintenance'
          : active.length
            ? 'degraded'
            : 'operational';
        sendJson(res, 200, { status, incidents: active });
      } else if (listRoute) {
        const parsed = inputSchema.safeParse(await readJson(req));
        if (!parsed.success)
          throw new BadRequestError(
            'Título, descripción, servicios afectados y estado son obligatorios',
          );
        const incident: PlatformIncident = {
          ...parsed.data,
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          resolvedAt: null,
          resolvedBy: null,
        };
        await repository.saveIncident(incident);
        sendJson(res, 201, incident);
      } else if (resolve && id) {
        const incident = await repository.resolveIncident(id, userId);
        if (!incident) throw new NotFoundError('Incidente activo no encontrado');
        sendJson(res, 200, incident);
      } else if (remove && id) {
        if (!(await repository.deleteIncident(id)))
          throw new NotFoundError('Incidente no encontrado');
        res.writeHead(204);
        res.end();
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      loggerFor('platform').error({ err: error }, 'incident storage unavailable');
      throw new HttpError(
        503,
        'No se pudo acceder al almacenamiento de incidentes. Intentá nuevamente.',
      );
    }
    return true;
  }
}
