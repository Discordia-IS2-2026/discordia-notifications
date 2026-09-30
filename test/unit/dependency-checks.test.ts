import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { dependencyChecks } from '../../src/health/dependency-checks.js';

test('dependency checks hit PostgreSQL, RabbitMQ and Redis', async () => {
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
  });

  assert.deepEqual(Object.keys(checks), ['postgres', 'rabbitmq', 'redis']);
  await checks.postgres();
  await checks.rabbitmq();
  await checks.redis();
  assert.deepEqual(calls, ['postgres:SELECT 1', 'rabbitmq', 'redis']);
});
