import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { groupUnreadByServer } from '../../src/read-states/read-states.repository.js';
import type {
  ReadStatesRepository,
  UnreadChannelRow,
  UnreadDirectRow,
} from '../../src/read-states/read-states.repository.js';
import { createRealtimeNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeNotifier } from '../../src/realtime/notifier.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';
import { assertProblemDetails } from '../helpers/problem-details.js';

type Call = [string, ...unknown[]];

// Lo que "quedó guardado": distinto de lo pedido, como cuando el señalador ya
// estaba más adelante. El evento tiene que llevar este valor, no el del request.
const storedReadAt = new Date('2026-09-30T13:00:00.000Z');
const remainingMentions = 1;
const storedReadAllAt = new Date('2026-09-30T14:00:00.000Z');

const storedDirectReadAt = new Date('2026-09-30T15:00:00.000Z');
const remainingDirects = 2;

const fakeRepository = (
  rows: UnreadChannelRow[] = [],
  { directs = [] as UnreadDirectRow[], participant = true } = {},
) => {
  const calls: Call[] = [];
  const repository: ReadStatesRepository = {
    // Sin registrar en `calls`: GET /read-states siempre la pide junto a listUnread.
    listUnreadDirects: async () => directs,
    ackDirect: async (userId, conversationId, readAt) => {
      calls.push(['ackDirect', userId, conversationId, readAt.toISOString()]);
      return participant ? { lastReadAt: storedDirectReadAt, unreadCount: remainingDirects } : null;
    },
    listUnread: async (userId) => {
      calls.push(['listUnread', userId]);
      return rows;
    },
    ack: async (userId, channelId, readAt) => {
      calls.push(['ack', userId, channelId, readAt.toISOString()]);
      return { lastReadAt: storedReadAt, mentionCount: remainingMentions };
    },
    ackAll: async (userId) => {
      calls.push(['ackAll', userId]);
      return storedReadAllAt;
    },
    listHistory: async () => [],
  };
  return { repository, calls };
};

const start = async (
  t: test.TestContext,
  repository: ReadStatesRepository,
  realtime?: RealtimeNotifier,
) => {
  const app: http.Server = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: repository,
    realtime,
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
const channelId = randomUUID();
const timeuuid = '581d3c50-bccb-11f1-8de9-0242ac120002'; // 2026-09-30T12:34:56.789Z

const ackRequest = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-user-id': userId, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('every read-states endpoint requires a valid x-user-id', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);
  const requests: Array<[string, RequestInit]> = [
    ['/read-states', {}],
    ['/read-states/ack-all', { method: 'POST' }],
    [`/read-states/${channelId}/ack`, ackRequest({ lastMessageId: timeuuid })],
    [`/read-states/directs/${channelId}/ack`, ackRequest({ lastMessageId: timeuuid })],
  ];

  for (const [path, init] of requests) {
    for (const header of [undefined, '', 'not-a-uuid', `${userId}x`]) {
      const headers = new Headers(init.headers);
      if (header === undefined) headers.delete('x-user-id');
      else headers.set('x-user-id', header);
      await assertProblemDetails(await fetch(base + path, { ...init, headers }), {
        status: 401,
        detail: 'a valid x-user-id is required',
        instance: path,
      });
    }
  }
  assert.deepEqual(calls, []);
});

test('GET /read-states groups the unread channels by server', async (t) => {
  const [serverA, serverB] = [randomUUID(), randomUUID()];
  const [channelA1, channelA2, channelB1] = [randomUUID(), randomUUID(), randomUUID()];
  const rows: UnreadChannelRow[] = [
    {
      serverId: serverA,
      channelId: channelA1,
      lastMessageId: timeuuid,
      lastMessageAt: new Date('2026-09-30T12:00:02.000Z'),
      mentionCount: 2,
    },
    {
      serverId: serverA,
      channelId: channelA2,
      lastMessageId: timeuuid,
      lastMessageAt: new Date('2026-09-30T12:00:01.000Z'),
      mentionCount: 0,
    },
    {
      serverId: serverB,
      channelId: channelB1,
      lastMessageId: timeuuid,
      lastMessageAt: new Date('2026-09-30T12:00:03.000Z'),
      mentionCount: 1,
    },
  ];
  const { repository, calls } = fakeRepository(rows);
  const base = await start(t, repository);

  const response = await fetch(`${base}/read-states/`, { headers: { 'x-user-id': userId } });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    servers: [
      {
        serverId: serverA,
        channels: [
          {
            channelId: channelA1,
            lastMessageId: timeuuid,
            lastMessageAt: '2026-09-30T12:00:02.000Z',
            mentionCount: 2,
          },
          {
            channelId: channelA2,
            lastMessageId: timeuuid,
            lastMessageAt: '2026-09-30T12:00:01.000Z',
            mentionCount: 0,
          },
        ],
      },
      {
        serverId: serverB,
        channels: [
          {
            channelId: channelB1,
            lastMessageId: timeuuid,
            lastMessageAt: '2026-09-30T12:00:03.000Z',
            mentionCount: 1,
          },
        ],
      },
    ],
    directs: [],
  });
  assert.deepEqual(calls, [['listUnread', userId]]);
});

test('GET /read-states answers { servers: [] } when nothing is unread', async (t) => {
  const base = await start(t, fakeRepository().repository);
  const response = await fetch(`${base}/read-states`, { headers: { 'x-user-id': userId } });
  assert.deepEqual(await response.json(), { servers: [], directs: [] });
  assert.deepEqual(groupUnreadByServer([]), []);
});

test('POST /read-states/:channelId/ack stores the timestamp embedded in the timeuuid', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  const response = await fetch(
    `${base}/read-states/${channelId.toUpperCase()}/ack`,
    ackRequest({ lastMessageId: timeuuid }),
  );

  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
  assert.deepEqual(calls, [['ack', userId, channelId.toUpperCase(), '2026-09-30T12:34:56.789Z']]);
});

test('POST /read-states/:channelId/ack validates the channelId before anything else', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (const invalid of ['general', '123', `${channelId}-extra`, '%20']) {
    await assertProblemDetails(
      // Sin x-user-id: el 400 del parámetro va antes que la identidad (criterio de servers).
      await fetch(`${base}/read-states/${invalid}/ack`, { method: 'POST' }),
      { status: 400, detail: 'channelId must be a UUID' },
    );
  }
  assert.deepEqual(calls, []);
});

test('POST /read-states/:channelId/ack rejects invalid bodies', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);
  const url = `${base}/read-states/${channelId}/ack`;
  const shape = 'body must be { "lastMessageId": "<timeuuid>" }';
  const timeuuidError = 'lastMessageId must be a version 1 UUID (timeuuid)';

  const cases: Array<[unknown, string]> = [
    [{}, shape],
    [[], shape],
    [null, shape],
    ['"texto"', shape],
    [{ lastMessageId: timeuuid, extra: true }, shape],
    [{ messageId: timeuuid }, shape],
    [{ lastMessageId: randomUUID() }, timeuuidError],
    [{ lastMessageId: 42 }, timeuuidError],
    [{ lastMessageId: null }, timeuuidError],
    [{ lastMessageId: 'not-a-uuid' }, timeuuidError],
  ];
  for (const [body, detail] of cases) {
    await assertProblemDetails(await fetch(url, ackRequest(body)), { status: 400, detail });
  }

  await assertProblemDetails(await fetch(url, ackRequest('{not json')), {
    status: 400,
    detail: 'invalid JSON body',
  });
  await assertProblemDetails(
    await fetch(url, ackRequest({ lastMessageId: timeuuid }, { 'content-type': 'text/plain' })),
    { status: 415 },
  );
  await assertProblemDetails(
    await fetch(url, ackRequest({ lastMessageId: timeuuid, padding: 'x'.repeat(17 * 1024) })),
    { status: 413 },
  );
  assert.deepEqual(calls, []);
});

test('POST /read-states/ack-all marks everything as read for the user', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  const response = await fetch(`${base}/read-states/ack-all`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(calls, [['ackAll', userId]]);
});

test('ack and ack-all emit read_state.updated with the stored value to the user room', async (t) => {
  const { repository } = fakeRepository();
  const { io, calls } = fakeIo();
  const base = await start(t, repository, createRealtimeNotifier(io, spyLogger().logger));

  const upper = channelId.toUpperCase();
  const ack = await fetch(
    `${base}/read-states/${upper}/ack`,
    ackRequest({ lastMessageId: timeuuid }),
  );
  assert.equal(ack.status, 204);
  const ackAll = await fetch(`${base}/read-states/ack-all`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });
  assert.equal(ackAll.status, 204);

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'read_state.updated',
      { channelId, lastReadAt: storedReadAt.toISOString(), mentionCount: remainingMentions },
    ],
    ['emit', `user:${userId}`, 'read_state.updated', { readAllAt: storedReadAllAt.toISOString() }],
  ]);
});

test('rejected acks emit nothing', async (t) => {
  const { repository } = fakeRepository();
  const { io, calls } = fakeIo();
  const base = await start(t, repository, createRealtimeNotifier(io, spyLogger().logger));

  await fetch(`${base}/read-states/${channelId}/ack`, ackRequest({ lastMessageId: 'nope' }));
  await fetch(`${base}/read-states/ack-all`, { method: 'POST' });

  assert.deepEqual(calls, []);
});

test('a failing emit does not change the 204', async (t) => {
  const { repository, calls } = fakeRepository();
  const { io } = fakeIo({ fail: true });
  const { entries, logger } = spyLogger();
  const base = await start(t, repository, createRealtimeNotifier(io, logger));

  const ack = await fetch(
    `${base}/read-states/${channelId}/ack`,
    ackRequest({ lastMessageId: timeuuid }),
  );
  const ackAll = await fetch(`${base}/read-states/ack-all`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });

  assert.equal(ack.status, 204);
  assert.equal(ackAll.status, 204);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    entries.map(([level, context]) => [level, context.event]),
    [
      ['warn', 'read_state.updated'],
      ['warn', 'read_state.updated'],
    ],
  );
});

test('read-states routes only accept their own method', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);
  const headers = { 'x-user-id': userId };

  for (const [path, method, allow] of [
    ['/read-states', 'POST', 'GET'],
    ['/read-states/ack-all', 'GET', 'POST'],
    [`/read-states/${channelId}/ack`, 'GET', 'POST'],
    [`/read-states/${channelId}/ack`, 'DELETE', 'POST'],
  ] as const) {
    const response = await fetch(base + path, { method, headers });
    assert.equal(response.headers.get('allow'), allow, `${method} ${path}`);
    await assertProblemDetails(response, { status: 405 });
  }
  await assertProblemDetails(await fetch(`${base}/read-states/${channelId}`, { headers }), {
    status: 404,
  });
  assert.deepEqual(calls, []);
});

test('OpenAPI and Swagger UI are served without x-user-id', async (t) => {
  const base = await start(t, fakeRepository().repository);

  for (const path of ['/docs', '/docs/']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await response.text(), /SwaggerUIBundle/);
  }
  for (const asset of ['/docs/swagger-ui.css', '/docs/swagger-ui-bundle.js']) {
    const response = await fetch(base + asset);
    assert.equal(response.status, 200, asset);
    await response.arrayBuffer();
  }
  await assertProblemDetails(await fetch(`${base}/docs`, { method: 'POST' }), { status: 405 });

  const response = await fetch(`${base}/openapi.json`);
  assert.equal(response.status, 200);
  const spec = await response.json();
  assert.equal(spec.openapi, '3.0.3');
  assert.deepEqual(Object.keys(spec.paths).sort(), [
    '/livez',
    '/notification-settings',
    '/notification-settings/channels/{channelId}',
    '/notification-settings/effective',
    '/notification-settings/servers/{serverId}',
    '/platform/incidents',
    '/platform/incidents/{id}',
    '/platform/incidents/{id}/resolve',
    '/platform/status',
    '/push/devices',
    '/push/preferences',
    '/push/subscriptions',
    '/push/vapid-public-key',
    '/read-states',
    '/read-states/ack-all',
    '/read-states/directs/{conversationId}/ack',
    '/read-states/history',
    '/read-states/ownership-transfers',
    '/read-states/ownership-transfers/ack',
    '/read-states/{channelId}/ack',
    '/readyz',
  ]);
  assert.deepEqual(spec.components.securitySchemes.UserId, {
    type: 'apiKey',
    in: 'header',
    name: 'x-user-id',
    description: spec.components.securitySchemes.UserId.description,
  });
  for (const [path, method] of [
    ['/read-states', 'get'],
    ['/read-states/{channelId}/ack', 'post'],
    ['/read-states/ack-all', 'post'],
    ['/read-states/history', 'get'],
    ['/read-states/ownership-transfers', 'get'],
    ['/read-states/ownership-transfers/ack', 'post'],
    ['/push/vapid-public-key', 'get'],
    ['/push/subscriptions', 'post'],
    ['/push/subscriptions', 'delete'],
    ['/push/devices', 'post'],
    ['/notification-settings', 'get'],
    ['/notification-settings/effective', 'get'],
    ['/notification-settings/servers/{serverId}', 'put'],
    ['/notification-settings/channels/{channelId}', 'put'],
    ['/push/devices', 'delete'],
    ['/push/preferences', 'get'],
    ['/push/preferences', 'put'],
  ] as const) {
    const operation = spec.paths[path][method];
    assert.deepEqual(operation.security, [{ UserId: [] }], path);
    assert.ok(operation.responses['401'].content['application/problem+json'], path);
  }
  for (const path of ['/livez', '/readyz']) {
    assert.deepEqual(spec.paths[path].get.security, [], path);
  }
  const ack = spec.paths['/read-states/{channelId}/ack'].post;
  assert.ok(ack.responses['204']);
  assert.ok(ack.responses['400']);
  assert.deepEqual(spec.components.schemas.AckReadState.required, ['lastMessageId']);
  assert.match(
    timeuuid,
    new RegExp(spec.components.schemas.AckReadState.properties.lastMessageId.pattern),
  );
  // El patrón documentado del token es el mismo que valida POST /push/devices.
  const tokenPattern = new RegExp(spec.components.schemas.PushDevice.properties.token.pattern);
  assert.match('ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', tokenPattern);
  assert.doesNotMatch('https://fcm.googleapis.com/fcm/send/abc', tokenPattern);
  assert.doesNotMatch(
    randomUUID(),
    new RegExp(spec.components.schemas.AckReadState.properties.lastMessageId.pattern),
  );
});

const conversationId = randomUUID();

test('GET /read-states adds the unread DM conversations as `directs`', async (t) => {
  const { repository } = fakeRepository([], {
    directs: [
      { conversationId, lastMessageAt: new Date('2026-10-20T12:05:00.000Z'), unreadCount: 3 },
    ],
  });
  const base = await start(t, repository);

  const response = await fetch(`${base}/read-states`, { headers: { 'x-user-id': userId } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    servers: [],
    directs: [{ conversationId, lastMessageAt: '2026-10-20T12:05:00.000Z', unreadCount: 3 }],
  });
});

test('POST /read-states/directs/:conversationId/ack stores the timeuuid and emits dm_read_state.updated', async (t) => {
  const { repository, calls } = fakeRepository();
  const { io, calls: emits } = fakeIo();
  const base = await start(t, repository, createRealtimeNotifier(io, spyLogger().logger));

  const response = await fetch(
    `${base}/read-states/directs/${conversationId.toUpperCase()}/ack`,
    ackRequest({ lastMessageId: timeuuid }),
  );

  assert.equal(response.status, 204);
  assert.deepEqual(calls, [
    ['ackDirect', userId, conversationId.toUpperCase(), '2026-09-30T12:34:56.789Z'],
  ]);
  assert.deepEqual(emits, [
    [
      'emit',
      `user:${userId}`,
      'dm_read_state.updated',
      {
        conversationId,
        lastReadAt: storedDirectReadAt.toISOString(),
        unreadCount: remainingDirects,
      },
    ],
  ]);
});

test('POST /read-states/directs/:conversationId/ack is 404 for a non participant, without emitting', async (t) => {
  const { repository } = fakeRepository([], { participant: false });
  const { io, calls: emits } = fakeIo();
  const base = await start(t, repository, createRealtimeNotifier(io, spyLogger().logger));
  const path = `/read-states/directs/${conversationId}/ack`;

  await assertProblemDetails(await fetch(base + path, ackRequest({ lastMessageId: timeuuid })), {
    status: 404,
    detail: 'conversation not found',
    instance: path,
  });
  assert.deepEqual(emits, []);
});

test('POST /read-states/directs/:conversationId/ack validates conversationId, method and body', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  await assertProblemDetails(
    await fetch(
      `${base}/read-states/directs/not-a-uuid/ack`,
      ackRequest({ lastMessageId: timeuuid }),
    ),
    { status: 400, detail: 'conversationId must be a UUID' },
  );
  await assertProblemDetails(
    await fetch(
      `${base}/read-states/directs/${conversationId}/ack`,
      ackRequest({ lastMessageId: randomUUID() }),
    ),
    { status: 400 },
  );
  const get = await fetch(`${base}/read-states/directs/${conversationId}/ack`, {
    headers: { 'x-user-id': userId },
  });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.deepEqual(calls, []);
});

test('a failing dm_read_state.updated emit does not change the 204', async (t) => {
  const { repository } = fakeRepository();
  const { io } = fakeIo({ fail: true });
  const base = await start(t, repository, createRealtimeNotifier(io, spyLogger().logger));

  const response = await fetch(
    `${base}/read-states/directs/${conversationId}/ack`,
    ackRequest({ lastMessageId: timeuuid }),
  );

  assert.equal(response.status, 204);
});
