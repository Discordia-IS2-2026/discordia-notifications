import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { dependencyChecks } from '../../src/health/dependency-checks.js';
import { createReadinessProbe } from '../../src/health/readiness.js';
import { spyLogger } from '../helpers/fake-io.js';

test('dependency checks hit PostgreSQL, RabbitMQ and Redis, and require SERVERS_SERVICE_URL', async () => {
  const calls: string[] = [];
  const prisma = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      calls.push(`postgres:${strings.join('?')}`);
      return [{ '?column?': 1 }];
    },
  } as unknown as Pick<PrismaClient, '$queryRaw'>;

  const checks = dependencyChecks({
    prisma,
    rabbitmq: {
      ping: async () => {
        calls.push('rabbitmq');
      },
    },
    redis: {
      ping: async () => {
        calls.push('redis');
        return 'PONG';
      },
    },
    serversUrl: 'http://servers:4020',
  });

  assert.deepEqual(Object.keys(checks), ['postgres', 'rabbitmq', 'redis', 'servers_url']);
  await checks.postgres();
  await checks.rabbitmq();
  await checks.redis();
  await checks.servers_url();
  assert.deepEqual(calls, ['postgres:SELECT 1', 'rabbitmq', 'redis']);
});

test('without SERVERS_SERVICE_URL the servers_url check fails (and /readyz is not ready)', async () => {
  const ok = async () => undefined;
  const checks = dependencyChecks({
    prisma: { $queryRaw: ok } as unknown as Pick<PrismaClient, '$queryRaw'>,
    rabbitmq: { ping: ok },
    redis: { ping: ok },
    serversUrl: null,
  });

  await assert.rejects(checks.servers_url(), /SERVERS_SERVICE_URL not configured/);
  const { entries, logger } = spyLogger();
  assert.deepEqual(await createReadinessProbe(checks, logger)(), {
    ready: false,
    checks: { postgres: 'ok', rabbitmq: 'ok', redis: 'ok', servers_url: 'unavailable' },
  });
  assert.equal(entries.at(-1)?.[1].dependency, 'servers_url');
});
