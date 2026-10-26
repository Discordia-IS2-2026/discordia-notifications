import type { PrismaClient } from '../generated/prisma/client.js';
import type { DependencyCheck } from './readiness.js';

export interface ReadinessDependencies {
  prisma: Pick<PrismaClient, '$queryRaw'>;
  rabbitmq: { ping(): Promise<void> };
  redis: { ping(): Promise<unknown> };
  /** SERVERS_SERVICE_URL (null si falta). */
  serversUrl: string | null;
}

/**
 * Un round trip real contra cada dependencia crítica; los nombres son los que expone
 * /readyz. `servers_url` solo mira la configuración, no que servers responda: sin
 * SERVERS_SERVICE_URL no hay notificaciones destacadas (fail-closed, ADR 0005) y eso
 * tiene que verse en el healthcheck. Que servers esté caído no saca de servicio a
 * notifications: lo cubre el fail-closed del gate.
 */
export const dependencyChecks = ({
  prisma,
  rabbitmq,
  redis,
  serversUrl,
}: ReadinessDependencies): Record<
  'postgres' | 'rabbitmq' | 'redis' | 'servers_url',
  DependencyCheck
> => ({
  postgres: () => prisma.$queryRaw`SELECT 1`,
  rabbitmq: () => rabbitmq.ping(),
  redis: () => redis.ping(),
  servers_url: async () => {
    if (!serversUrl) throw new Error('SERVERS_SERVICE_URL not configured');
  },
});
