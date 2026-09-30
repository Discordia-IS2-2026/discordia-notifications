import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../../src/config/index.js';

const baseEnv = {
  DATABASE_URL: 'postgresql://u:p@db:5432/discordia_notifications',
  RABBITMQ_URL: 'amqp://guest:guest@rabbitmq:5672',
  REDIS_URL: 'redis://redis:6379',
  JWT_SECRET: 'secret',
};

test('loadConfig applies defaults for optional variables', () => {
  const config = loadConfig(baseEnv);

  assert.equal(config.nodeEnv, 'development');
  assert.equal(config.logLevel, 'info');
  assert.equal(config.port, 4040);
  assert.equal(config.database.url, baseEnv.DATABASE_URL);
  assert.equal(config.rabbitmq.url, baseEnv.RABBITMQ_URL);
  assert.equal(config.rabbitmq.messagingExchange, 'discordia.messaging');
  assert.equal(config.rabbitmq.serversExchange, 'discordia.servers');
  assert.equal(config.redis.url, baseEnv.REDIS_URL);
  assert.equal(config.jwtSecret, 'secret');
});

test('loadConfig reads explicit values', () => {
  const config = loadConfig({
    ...baseEnv,
    NODE_ENV: 'production',
    LOG_LEVEL: 'debug',
    PORT: '5000',
    RABBITMQ_MESSAGING_EXCHANGE: 'custom.messaging',
    RABBITMQ_SERVERS_EXCHANGE: 'custom.servers',
  });

  assert.equal(config.nodeEnv, 'production');
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.port, 5000);
  assert.equal(config.rabbitmq.messagingExchange, 'custom.messaging');
  assert.equal(config.rabbitmq.serversExchange, 'custom.servers');
});

test('loadConfig treats empty optional values as unset', () => {
  const config = loadConfig({
    ...baseEnv,
    PORT: '',
    RABBITMQ_MESSAGING_EXCHANGE: '',
    RABBITMQ_SERVERS_EXCHANGE: '',
  });

  assert.equal(config.port, 4040);
  assert.equal(config.rabbitmq.messagingExchange, 'discordia.messaging');
  assert.equal(config.rabbitmq.serversExchange, 'discordia.servers');
});

for (const name of ['DATABASE_URL', 'RABBITMQ_URL', 'REDIS_URL', 'JWT_SECRET'] as const) {
  test(`loadConfig fails fast when ${name} is missing or empty`, () => {
    const message = `Missing required environment variable: ${name}`;
    assert.throws(() => loadConfig({ ...baseEnv, [name]: undefined }), { message });
    assert.throws(() => loadConfig({ ...baseEnv, [name]: '' }), { message });
  });
}

test('loadConfig rejects a non-integer PORT', () => {
  assert.throws(() => loadConfig({ ...baseEnv, PORT: 'abc' }), {
    message: 'Invalid value for PORT: expected an integer, got "abc"',
  });
});
