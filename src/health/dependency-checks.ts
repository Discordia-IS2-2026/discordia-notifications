import type { PrismaClient } from '../generated/prisma/client.js';
import type { DependencyCheck } from './readiness.js';

export interface ReadinessDependencies {
  prisma: Pick<PrismaClient, '$queryRaw'>;
  rabbitmq: { ping(): Promise<void> };
  redis: { ping(): Promise<unknown> };
}

/** Un round trip real contra cada dependencia crítica; los nombres son los que expone /readyz. */
export const dependencyChecks = ({
  prisma,
  rabbitmq,
  redis,
}: ReadinessDependencies): Record<'postgres' | 'rabbitmq' | 'redis', DependencyCheck> => ({
  postgres: () => prisma.$queryRaw`SELECT 1`,
  rabbitmq: () => rabbitmq.ping(),
  redis: () => redis.ping(),
});
