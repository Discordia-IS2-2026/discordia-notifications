import assert from 'node:assert/strict';
import { once } from 'node:events';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { createClient } from 'redis';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/index.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { dependencyChecks } from '../../src/health/dependency-checks.js';
import { createReadinessProbe } from '../../src/health/readiness.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { RabbitMQConnection } from '../../src/infra/rabbitmq/connection.js';
import { closeRedisClients, getRedisPubClient, initRedisClients } from '../../src/infra/redis.js';
import { loggerFor } from '../../src/logging/logger.js';
import { unusedReadStates } from '../helpers/read-states.js';

// Requiere PostgreSQL (con migraciones aplicadas), RabbitMQ y Redis reales,
// configurados por DATABASE_URL, RABBITMQ_URL y REDIS_URL (.env o CI).

const logger = loggerFor('readyz-integration');
// Puerto 1: nada escucha ahí, la conexión se rechaza de inmediato.
const UNREACHABLE_HOST = '127.0.0.1:1';

const serve = async (app: http.Server): Promise<string> => {
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
};

const close = (app: http.Server): Promise<void> =>
  new Promise((resolve, reject) => app.close((error) => (error ? reject(error) : resolve())));

test('/readyz against real PostgreSQL, RabbitMQ and Redis', async (t) => {
  const rabbitmq = new RabbitMQConnection(config.rabbitmq.url, logger);
  await initRedisClients();
  await rabbitmq.start();
  t.after(async () => {
    await rabbitmq.close();
    await closeRedisClients();
    await disconnectPrisma();
  });

  await t.test('answers 200 when every dependency is reachable', async (st) => {
    assert.equal(rabbitmq.isConnected(), true, 'RabbitMQ must be reachable at RABBITMQ_URL');
    const app = createApp({
      readiness: createReadinessProbe(
        dependencyChecks({
          prisma,
          rabbitmq,
          redis: getRedisPubClient(),
          serversUrl: 'http://servers:4020',
        }),
        logger,
      ),
      readStates: unusedReadStates,
    });
    const baseUrl = await serve(app);
    st.after(() => close(app));

    const response = await fetch(`${baseUrl}/readyz`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: 'ready',
      checks: { postgres: 'ok', rabbitmq: 'ok', redis: 'ok', servers_url: 'ok' },
    });
  });

  await t.test('answers 503 naming each unreachable dependency', async (st) => {
    const deadRabbitmq = new RabbitMQConnection(`amqp://guest:guest@${UNREACHABLE_HOST}`, logger, {
      initialReconnectDelayMs: 60_000,
    });
    await deadRabbitmq.start();
    // Nunca se conecta: ping() falla con "The client is closed".
    const deadRedis = createClient({ url: `redis://${UNREACHABLE_HOST}` });
    const deadPrisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: `postgresql://x:x@${UNREACHABLE_HOST}/x` }),
    });
    st.after(async () => {
      await deadRabbitmq.close();
      await deadPrisma.$disconnect();
    });

    const cases = [
      {
        deps: {
          prisma: deadPrisma,
          rabbitmq,
          redis: getRedisPubClient(),
          serversUrl: 'http://servers:4020',
        },
        checks: { postgres: 'unavailable', rabbitmq: 'ok', redis: 'ok', servers_url: 'ok' },
      },
      {
        deps: {
          prisma,
          rabbitmq: deadRabbitmq,
          redis: getRedisPubClient(),
          serversUrl: 'http://servers:4020',
        },
        checks: { postgres: 'ok', rabbitmq: 'unavailable', redis: 'ok', servers_url: 'ok' },
      },
      {
        deps: { prisma, rabbitmq, redis: deadRedis, serversUrl: 'http://servers:4020' },
        checks: { postgres: 'ok', rabbitmq: 'ok', redis: 'unavailable', servers_url: 'ok' },
      },
      // Sin SERVERS_SERVICE_URL: fail-closed, pero visible en el healthcheck.
      {
        deps: { prisma, rabbitmq, redis: getRedisPubClient(), serversUrl: null },
        checks: { postgres: 'ok', rabbitmq: 'ok', redis: 'ok', servers_url: 'unavailable' },
      },
    ];

    for (const { deps, checks } of cases) {
      const app = createApp({
        readiness: createReadinessProbe(dependencyChecks(deps), logger, 3000),
        readStates: unusedReadStates,
      });
      const baseUrl = await serve(app);
      try {
        const response = await fetch(`${baseUrl}/readyz`);
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { status: 'not ready', checks });
      } finally {
        await close(app);
      }
    }
  });

  await t.test('the initial migration created processed_events', async () => {
    const eventId = crypto.randomUUID();
    try {
      await prisma.processedEvent.create({ data: { eventId } });
      const row = await prisma.processedEvent.findUnique({ where: { eventId } });
      assert.equal(row?.eventId, eventId);
      assert.ok(row?.processedAt instanceof Date);
    } finally {
      await prisma.processedEvent.deleteMany({ where: { eventId } });
    }
  });
});
