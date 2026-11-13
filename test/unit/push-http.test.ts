import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import {
  isValidPushEndpoint,
  parsePushSubscription,
} from '../../src/push/push-subscription.dto.js';
import type { PushRepository } from '../../src/push/push.repository.js';
import { assertProblemDetails } from '../helpers/problem-details.js';
import { unusedReadStates } from '../helpers/read-states.js';

type Call = [string, ...unknown[]];

const fakeRepository = ({ enabled = true } = {}) => {
  const calls: Call[] = [];
  const repository: PushRepository = {
    saveSubscription: async (userId, subscription, userAgent) => {
      calls.push(['saveSubscription', userId, subscription, userAgent]);
    },
    deleteSubscription: async (userId, endpoint) => {
      calls.push(['deleteSubscription', userId, endpoint]);
    },
    upsertDevice: async (userId, device, userAgent) => {
      calls.push(['upsertDevice', userId, device, userAgent]);
    },
    deleteDevice: async (userId, token) => {
      calls.push(['deleteDevice', userId, token]);
    },
    isPushEnabled: async (userId) => {
      calls.push(['isPushEnabled', userId]);
      return enabled;
    },
    setPushEnabled: async (userId, value) => {
      calls.push(['setPushEnabled', userId, value]);
    },
    listTargets: async () => {
      throw new Error('the HTTP API never sends pushes');
    },
    deleteTarget: async () => {
      throw new Error('the HTTP API never sends pushes');
    },
    unreadMentions: async () => {
      throw new Error('the HTTP API never sends pushes');
    },
    unreadDirectMessages: async () => {
      throw new Error('the HTTP API never sends pushes');
    },
  };
  return { repository, calls };
};

const start = async (
  t: test.TestContext,
  repository: PushRepository | null,
  vapidPublicKey: string | null = 'BPublicKey',
) => {
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: unusedReadStates,
    push: repository ? { repository, vapidPublicKey } : undefined,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        app.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
};

const userId = randomUUID();
const endpoint = 'https://fcm.googleapis.com/fcm/send/abc:def';
const keys = {
  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};

const token = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';

const json = (method: string, body: unknown, headers: Record<string, string> = {}) => ({
  method,
  headers: { 'content-type': 'application/json', 'x-user-id': userId, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('every push endpoint requires a valid x-user-id', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (const [method, path, body] of [
    ['GET', '/push/vapid-public-key', undefined],
    ['POST', '/push/subscriptions', { endpoint, keys }],
    ['DELETE', '/push/subscriptions', { endpoint }],
    ['POST', '/push/devices', { token, platform: 'android' }],
    ['DELETE', '/push/devices', { token }],
    ['GET', '/push/preferences', undefined],
    ['PUT', '/push/preferences', { enabled: false }],
  ] as const) {
    for (const userHeader of [undefined, 'not-a-uuid']) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (userHeader) headers['x-user-id'] = userHeader;
      const response = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      await assertProblemDetails(response, { status: 401, instance: path });
    }
  }
  assert.deepEqual(calls, []);
});

test('GET /push/vapid-public-key returns the public key, or 404 when push is disabled', async (t) => {
  const enabled = await start(t, fakeRepository().repository, 'BPublicKey');
  const response = await fetch(`${enabled}/push/vapid-public-key`, {
    headers: { 'x-user-id': userId },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { publicKey: 'BPublicKey' });

  const disabled = await start(t, fakeRepository().repository, null);
  await assertProblemDetails(
    await fetch(`${disabled}/push/vapid-public-key`, { headers: { 'x-user-id': userId } }),
    { status: 404, detail: 'push notifications are disabled' },
  );
});

test('POST /push/subscriptions stores the subscription with the user agent', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  // La forma de PushSubscription.toJSON(), con su expirationTime.
  const response = await fetch(
    `${base}/push/subscriptions`,
    json('POST', { endpoint, expirationTime: null, keys }, { 'user-agent': 'Firefox/131' }),
  );

  assert.equal(response.status, 204);
  assert.deepEqual(calls, [
    ['saveSubscription', userId, { endpoint, p256dh: keys.p256dh, auth: keys.auth }, 'Firefox/131'],
  ]);
});

test('POST /push/subscriptions rejects invalid bodies before touching the repository', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (const [body, detail] of [
    ['{', 'invalid JSON body'],
    [[], 'body must be { "endpoint": "...", "keys": { "p256dh", "auth" } }'],
    [{ endpoint }, 'body must be { "endpoint": "...", "keys": { "p256dh", "auth" } }'],
    [
      { endpoint, keys, extra: 1 },
      'body must be { "endpoint": "...", "keys": { "p256dh", "auth" } }',
    ],
    [
      { endpoint, keys: { ...keys, other: 'x' } },
      'body must be { "endpoint": "...", "keys": { "p256dh", "auth" } }',
    ],
    [
      { endpoint: 'http://fcm.googleapis.com/x', keys },
      'endpoint must be an https URL of a push service',
    ],
    [{ endpoint: 42, keys }, 'endpoint must be an https URL of a push service'],
    [
      { endpoint, keys: { p256dh: 'no spaces', auth: keys.auth } },
      'keys.p256dh and keys.auth must be base64url strings',
    ],
    [
      { endpoint, keys: { p256dh: keys.p256dh, auth: '' } },
      'keys.p256dh and keys.auth must be base64url strings',
    ],
  ] as const) {
    await assertProblemDetails(await fetch(`${base}/push/subscriptions`, json('POST', body)), {
      status: 400,
      detail,
    });
  }
  await assertProblemDetails(
    await fetch(`${base}/push/subscriptions`, {
      method: 'POST',
      headers: { 'x-user-id': userId },
      body: JSON.stringify({ endpoint, keys }),
    }),
    { status: 415 },
  );
  assert.deepEqual(calls, []);
});

test('DELETE /push/subscriptions removes it for the user and is idempotent', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (let i = 0; i < 2; i += 1) {
    const response = await fetch(`${base}/push/subscriptions`, json('DELETE', { endpoint }));
    assert.equal(response.status, 204);
  }
  assert.deepEqual(calls, [
    ['deleteSubscription', userId, endpoint],
    ['deleteSubscription', userId, endpoint],
  ]);

  for (const body of [{}, { endpoint: '' }, { endpoint, keys }]) {
    await assertProblemDetails(await fetch(`${base}/push/subscriptions`, json('DELETE', body)), {
      status: 400,
      detail: 'body must be { "endpoint": "..." }',
    });
  }
});

test('POST /push/devices stores the Expo device with its platform and user agent', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (const [device, agent] of [
    [{ token, platform: 'android' }, 'okhttp/4.12.0'],
    [{ token: 'ExpoPushToken[legacy-format]', platform: 'ios' }, 'Expo/1 CFNetwork'],
  ] as const) {
    const response = await fetch(
      `${base}/push/devices`,
      json('POST', device, { 'user-agent': agent }),
    );
    assert.equal(response.status, 204);
  }
  assert.deepEqual(calls, [
    ['upsertDevice', userId, { token, platform: 'android' }, 'okhttp/4.12.0'],
    [
      'upsertDevice',
      userId,
      { token: 'ExpoPushToken[legacy-format]', platform: 'ios' },
      'Expo/1 CFNetwork',
    ],
  ]);
});

test('POST /push/devices rejects invalid bodies before touching the repository', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);
  const detail =
    'body must be { "token": "ExponentPushToken[...]", "platform": "android" | "ios" }';

  for (const [body, expected] of [
    ['{', 'invalid JSON body'],
    [[], detail],
    [{ token }, detail],
    [{ platform: 'android' }, detail],
    [{ token, platform: 'web' }, detail],
    [{ token, platform: 'android', extra: 1 }, detail],
    [{ token: 'not-an-expo-token', platform: 'android' }, detail],
    [{ token: 'ExponentPushToken[]', platform: 'android' }, detail],
    [{ token: endpoint, platform: 'android' }, detail],
    [{ token: `ExponentPushToken[${'x'.repeat(300)}]`, platform: 'android' }, detail],
    [{ token: 42, platform: 'android' }, detail],
  ] as const) {
    await assertProblemDetails(await fetch(`${base}/push/devices`, json('POST', body)), {
      status: 400,
      detail: expected,
    });
  }
  await assertProblemDetails(
    await fetch(`${base}/push/devices`, {
      method: 'POST',
      headers: { 'x-user-id': userId },
      body: JSON.stringify({ token, platform: 'android' }),
    }),
    { status: 415 },
  );
  assert.deepEqual(calls, []);
});

test('DELETE /push/devices removes it for the user and is idempotent', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (let i = 0; i < 2; i += 1) {
    const response = await fetch(`${base}/push/devices`, json('DELETE', { token }));
    assert.equal(response.status, 204);
  }
  assert.deepEqual(calls, [
    ['deleteDevice', userId, token],
    ['deleteDevice', userId, token],
  ]);

  for (const body of [{}, { token: 'nope' }, { token, platform: 'android' }]) {
    await assertProblemDetails(await fetch(`${base}/push/devices`, json('DELETE', body)), {
      status: 400,
      detail: 'body must be { "token": "ExponentPushToken[...]" }',
    });
  }
});

test('the device endpoints work without VAPID (web push disabled)', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository, null);

  const response = await fetch(
    `${base}/push/devices`,
    json('POST', { token, platform: 'android' }),
  );
  assert.equal(response.status, 204);
  assert.equal(calls.length, 1);
});

test('GET and PUT /push/preferences read and change push_enabled', async (t) => {
  const { repository, calls } = fakeRepository({ enabled: false });
  const base = await start(t, repository);

  const read = await fetch(`${base}/push/preferences`, { headers: { 'x-user-id': userId } });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await read.json(), { enabled: false });

  const write = await fetch(`${base}/push/preferences`, json('PUT', { enabled: true }));
  assert.equal(write.status, 200);
  assert.deepEqual(await write.json(), { enabled: true });

  for (const body of [{ enabled: 'yes' }, {}, { enabled: true, extra: 1 }, null]) {
    await assertProblemDetails(await fetch(`${base}/push/preferences`, json('PUT', body)), {
      status: 400,
      detail: 'body must be { "enabled": true | false }',
    });
  }
  assert.deepEqual(calls, [
    ['isPushEnabled', userId],
    ['setPushEnabled', userId, true],
  ]);
});

test('push routes only accept their own methods', async (t) => {
  const base = await start(t, fakeRepository().repository);

  for (const [path, method, allow] of [
    ['/push/vapid-public-key', 'POST', 'GET'],
    ['/push/subscriptions', 'GET', 'POST, DELETE'],
    ['/push/subscriptions', 'PUT', 'POST, DELETE'],
    ['/push/devices', 'GET', 'POST, DELETE'],
    ['/push/devices', 'PUT', 'POST, DELETE'],
    ['/push/preferences', 'POST', 'GET, PUT'],
    ['/push/preferences', 'DELETE', 'GET, PUT'],
  ] as const) {
    const response = await fetch(base + path, { method, headers: { 'x-user-id': userId } });
    await assertProblemDetails(response, { status: 405 });
    assert.equal(response.headers.get('allow'), allow, `${method} ${path}`);
  }
});

test('without the push API wired, /push routes do not exist', async (t) => {
  const base = await start(t, null);

  await assertProblemDetails(
    await fetch(`${base}/push/preferences`, { headers: { 'x-user-id': userId } }),
    { status: 404, detail: 'route not found' },
  );
});

test('push endpoints must be https URLs of a named host', () => {
  for (const valid of [
    endpoint,
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
  ]) {
    assert.equal(isValidPushEndpoint(valid), true, valid);
  }
  for (const invalid of [
    'http://fcm.googleapis.com/fcm/send/x',
    'ftp://fcm.googleapis.com/x',
    'https://localhost/push',
    'https://push.localhost/x',
    'https://127.0.0.1/push',
    'https://10.0.0.5/push',
    'https://[::1]/push',
    'https://user:pass@fcm.googleapis.com/x',
    `https://fcm.googleapis.com/${'a'.repeat(2048)}`,
    'not a url',
    '',
    null,
  ]) {
    assert.equal(isValidPushEndpoint(invalid), false, String(invalid));
  }
  assert.deepEqual(parsePushSubscription({ endpoint, keys }), { endpoint, ...keys });
});
