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

const vapidEnv = {
  VAPID_PUBLIC_KEY: 'public-key',
  VAPID_PRIVATE_KEY: 'private-key',
  VAPID_SUBJECT: 'mailto:equipo@discordia.local',
};

test('loadConfig leaves push disabled when no VAPID variable is set', () => {
  assert.deepEqual(loadConfig(baseEnv).push, {
    vapid: null,
    missing: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'],
    expoAccessToken: null,
  });
});

test('loadConfig enables push with the three VAPID variables', () => {
  assert.deepEqual(loadConfig({ ...baseEnv, ...vapidEnv }).push, {
    vapid: { publicKey: 'public-key', privateKey: 'private-key', subject: vapidEnv.VAPID_SUBJECT },
    missing: [],
    expoAccessToken: null,
  });
  const https = loadConfig({ ...baseEnv, ...vapidEnv, VAPID_SUBJECT: 'https://discordia.app' });
  assert.equal(https.push.vapid?.subject, 'https://discordia.app');
});

for (const name of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] as const) {
  test(`loadConfig disables push (without failing) when ${name} is missing or empty`, () => {
    for (const value of [undefined, '']) {
      const { push } = loadConfig({ ...baseEnv, ...vapidEnv, [name]: value });
      assert.deepEqual(push, { vapid: null, missing: [name], expoAccessToken: null });
    }
  });
}

test('loadConfig rejects a VAPID_SUBJECT that is not mailto: nor https:', () => {
  for (const subject of ['equipo@discordia.local', 'http://discordia.app', 'mailto:']) {
    assert.throws(() => loadConfig({ ...baseEnv, ...vapidEnv, VAPID_SUBJECT: subject }), {
      message: 'Invalid value for VAPID_SUBJECT: expected a mailto: or https: URL',
    });
  }
});

test('loadConfig reads the optional EXPO_ACCESS_TOKEN, with or without VAPID', () => {
  assert.equal(loadConfig(baseEnv).push.expoAccessToken, null);
  assert.equal(loadConfig({ ...baseEnv, EXPO_ACCESS_TOKEN: '' }).push.expoAccessToken, null);
  assert.equal(
    loadConfig({ ...baseEnv, EXPO_ACCESS_TOKEN: 'expo-token' }).push.expoAccessToken,
    'expo-token',
  );
  assert.equal(
    loadConfig({ ...baseEnv, ...vapidEnv, EXPO_ACCESS_TOKEN: 'expo-token' }).push.expoAccessToken,
    'expo-token',
  );
});

test('loadConfig keeps a 30-day notification history by default', () => {
  assert.equal(loadConfig(baseEnv).history.days, 30);
  assert.equal(loadConfig({ ...baseEnv, NOTIFICATION_HISTORY_DAYS: '' }).history.days, 30);
});

test('loadConfig reads NOTIFICATION_HISTORY_DAYS', () => {
  assert.equal(loadConfig({ ...baseEnv, NOTIFICATION_HISTORY_DAYS: '7' }).history.days, 7);
});

test('loadConfig rejects a NOTIFICATION_HISTORY_DAYS that is not a positive integer', () => {
  assert.throws(() => loadConfig({ ...baseEnv, NOTIFICATION_HISTORY_DAYS: 'week' }), {
    message: 'Invalid value for NOTIFICATION_HISTORY_DAYS: expected an integer, got "week"',
  });
  for (const value of ['0', '-3']) {
    assert.throws(() => loadConfig({ ...baseEnv, NOTIFICATION_HISTORY_DAYS: value }), {
      message: `Invalid value for NOTIFICATION_HISTORY_DAYS: expected a positive integer, got "${value}"`,
    });
  }
});
