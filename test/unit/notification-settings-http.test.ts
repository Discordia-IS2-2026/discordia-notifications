import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import type {
  KnownChannel,
  NotificationSettingRow,
  NotificationSettingsRepository,
  ScopeSettings,
} from '../../src/notification-settings/notification-settings.repository.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import type { NotificationSettingChange, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { assertProblemDetails } from '../helpers/problem-details.js';
import { unusedReadStates } from '../helpers/read-states.js';

const userId = randomUUID();
const serverId = randomUUID();
const channelId = randomUUID();

type Call = [string, ...unknown[]];

interface FakeOptions {
  member?: boolean;
  channel?: KnownChannel | null;
  rows?: NotificationSettingRow[];
  found?: ScopeSettings;
  removed?: string | null;
}

const fakeRepository = ({
  member = true,
  channel = null,
  rows = [],
  found = { server: null, channel: null, parent: null },
  removed = serverId,
}: FakeOptions = {}) => {
  const calls: Call[] = [];
  const repository: NotificationSettingsRepository = {
    list: async (user) => {
      calls.push(['list', user]);
      return rows;
    },
    save: async (user, scope, setting) => {
      calls.push(['save', user, scope, setting]);
      return { scopeType: scope.type, scopeId: scope.id, serverId: scope.serverId, ...setting };
    },
    remove: async (user, scopeType, scopeId) => {
      calls.push(['remove', user, scopeType, scopeId]);
      return removed;
    },
    isActiveMember: async (user, server) => {
      calls.push(['isActiveMember', user, server]);
      return member;
    },
    knownChannel: async () => channel,
    find: async (user, server, channel, parent) => {
      calls.push(['find', user, server, channel, parent]);
      return found;
    },
  };
  return { repository, calls };
};

const recordingRealtime = () => {
  const updates: Array<[string, NotificationSettingChange]> = [];
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    settingsUpdated: (user, setting) => {
      updates.push([user, setting]);
    },
  };
  return { realtime, updates };
};

const start = async (
  t: test.TestContext,
  repository: NotificationSettingsRepository | null,
  realtime: RealtimeNotifier = noopNotifier,
) => {
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: unusedReadStates,
    realtime,
    notificationSettings: repository ?? undefined,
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

const request = (method: string, body?: unknown, headers: Record<string, string> = {}) => ({
  method,
  headers: { 'content-type': 'application/json', 'x-user-id': userId, ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});

const serverPath = `/notification-settings/servers/${serverId}`;
const channelPath = `/notification-settings/channels/${channelId}`;

test('every notification-settings endpoint requires a valid x-user-id', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);

  for (const [method, path, body] of [
    ['GET', '/notification-settings', undefined],
    ['GET', `/notification-settings/effective?serverId=${serverId}`, undefined],
    ['PUT', serverPath, { level: 'all', muted: false }],
    ['DELETE', serverPath, undefined],
    ['PUT', channelPath, { serverId, level: 'all', muted: false }],
    ['DELETE', channelPath, undefined],
  ] as const) {
    for (const userHeader of [undefined, 'not-a-uuid']) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (userHeader) headers['x-user-id'] = userHeader;
      const response = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      await assertProblemDetails(response, { status: 401 });
    }
  }
  assert.deepEqual(calls, []);
});

test('GET /notification-settings lists only the user settings, split by scope', async (t) => {
  const otherChannel = randomUUID();
  const { repository, calls } = fakeRepository({
    rows: [
      { scopeType: 'server', scopeId: serverId, serverId, level: 'none', muted: false },
      { scopeType: 'channel', scopeId: otherChannel, serverId, level: null, muted: true },
    ],
  });
  const base = await start(t, repository);

  const response = await fetch(`${base}/notification-settings`, request('GET'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    servers: [{ serverId, level: 'none', muted: false }],
    channels: [{ serverId, channelId: otherChannel, level: null, muted: true }],
  });
  assert.deepEqual(calls, [['list', userId]]);
});

test('PUT a server setting: saved for an active member, then announced to the user sockets', async (t) => {
  const { repository, calls } = fakeRepository();
  const { realtime, updates } = recordingRealtime();
  const base = await start(t, repository, realtime);

  const response = await fetch(
    base + serverPath,
    request('PUT', { level: 'mentions', muted: true }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { serverId, level: 'mentions', muted: true });
  assert.deepEqual(calls, [
    ['isActiveMember', userId, serverId],
    [
      'save',
      userId,
      { type: 'server', id: serverId, serverId },
      { level: 'mentions', muted: true },
    ],
  ]);
  assert.deepEqual(updates, [
    [userId, { scopeType: 'server', scopeId: serverId, serverId, level: 'mentions', muted: true }],
  ]);
});

test('PUT a server setting of a server the user is not an active member of is a 404', async (t) => {
  const { repository, calls } = fakeRepository({ member: false });
  const base = await start(t, repository);

  await assertProblemDetails(
    await fetch(base + serverPath, request('PUT', { level: 'all', muted: false })),
    {
      status: 404,
      detail: 'server not found',
    },
  );
  assert.equal(
    calls.some(([name]) => name === 'save'),
    false,
  );
});

test('PUT bodies are validated before touching the repository', async (t) => {
  const { repository, calls } = fakeRepository();
  const base = await start(t, repository);
  const serverDetail =
    'body must be { "level": "all" | "mentions" | "none" | null, "muted": boolean }';
  const channelDetail =
    'body must be { "serverId": "<uuid>", "level": "all" | "mentions" | "none" | null, "muted": boolean }';

  for (const [body, detail] of [
    ['{', 'invalid JSON body'],
    [{}, serverDetail],
    [{ level: 'all' }, serverDetail],
    [{ level: 'loud', muted: false }, serverDetail],
    [{ level: 'all', muted: 'yes' }, serverDetail],
    [{ level: 'all', muted: false, extra: 1 }, serverDetail],
  ] as const) {
    await assertProblemDetails(await fetch(base + serverPath, request('PUT', body)), {
      status: 400,
      detail,
    });
  }
  for (const body of [
    { level: 'all', muted: false },
    { serverId: 'nope', level: 'all', muted: false },
    { serverId, level: 'all', muted: false, extra: true },
  ]) {
    await assertProblemDetails(await fetch(base + channelPath, request('PUT', body)), {
      status: 400,
      detail: channelDetail,
    });
  }
  await assertProblemDetails(
    await fetch(
      `${base}/notification-settings/servers/not-a-uuid`,
      request('PUT', { level: 'all', muted: false }),
    ),
    { status: 400, detail: 'serverId must be a UUID' },
  );
  await assertProblemDetails(
    await fetch(`${base}/notification-settings/channels/not-a-uuid`, request('DELETE')),
    { status: 400, detail: 'channelId must be a UUID' },
  );
  assert.deepEqual(calls, []);
});

test('PUT a channel setting: requires membership; a known channel must belong to that server', async (t) => {
  const body = { serverId, level: 'all', muted: false };

  const unknown = fakeRepository({ channel: null });
  const base = await start(t, unknown.repository);
  const saved = await fetch(base + channelPath, request('PUT', body));
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { serverId, channelId, level: 'all', muted: false });
  assert.deepEqual(unknown.calls.at(-1), [
    'save',
    userId,
    { type: 'channel', id: channelId, serverId },
    { level: 'all', muted: false },
  ]);

  // Canal conocido sin server_id todavía: se acepta.
  const pending = fakeRepository({ channel: { serverId: null, deleted: false } });
  const pendingBase = await start(t, pending.repository);
  assert.equal((await fetch(pendingBase + channelPath, request('PUT', body))).status, 200);

  for (const [name, options] of [
    ['other server', { channel: { serverId: randomUUID(), deleted: false } }],
    ['deleted channel', { channel: { serverId, deleted: true } }],
  ] as const) {
    const { repository, calls } = fakeRepository(options);
    const caseBase = await start(t, repository);
    await assertProblemDetails(await fetch(caseBase + channelPath, request('PUT', body)), {
      status: 404,
      detail: 'channel not found',
    });
    assert.equal(
      calls.some(([call]) => call === 'save'),
      false,
      name,
    );
  }

  const notMember = fakeRepository({ member: false });
  const notMemberBase = await start(t, notMember.repository);
  await assertProblemDetails(await fetch(notMemberBase + channelPath, request('PUT', body)), {
    status: 404,
    detail: 'server not found',
  });
});

test('DELETE goes back to inheriting, is idempotent, and announces the cleared setting', async (t) => {
  const { repository, calls } = fakeRepository({ removed: serverId });
  const { realtime, updates } = recordingRealtime();
  const base = await start(t, repository, realtime);

  assert.equal((await fetch(base + serverPath, request('DELETE'))).status, 204);
  assert.equal((await fetch(base + channelPath, request('DELETE'))).status, 204);

  assert.deepEqual(calls, [
    ['remove', userId, 'server', serverId],
    ['remove', userId, 'channel', channelId],
  ]);
  const cleared = { level: null, muted: false, serverId };
  assert.deepEqual(updates, [
    [userId, { scopeType: 'server', scopeId: serverId, ...cleared }],
    [userId, { scopeType: 'channel', scopeId: channelId, ...cleared }],
  ]);

  // Sin fila (nada que borrar) en un canal: 204 y sin evento (no se sabe el servidor).
  const nothing = fakeRepository({ removed: null });
  const recorded = recordingRealtime();
  const nothingBase = await start(t, nothing.repository, recorded.realtime);
  assert.equal((await fetch(nothingBase + channelPath, request('DELETE'))).status, 204);
  assert.deepEqual(recorded.updates, []);
});

test('GET /notification-settings/effective resolves channel > server > default', async (t) => {
  const { repository, calls } = fakeRepository({
    found: {
      server: { level: 'none', muted: false },
      channel: { level: 'all', muted: false },
      parent: null,
    },
  });
  const base = await start(t, repository);

  const forChannel = await fetch(
    `${base}/notification-settings/effective?serverId=${serverId}&channelId=${channelId}`,
    request('GET'),
  );
  assert.equal(forChannel.status, 200);
  assert.deepEqual(await forChannel.json(), {
    serverId,
    channelId,
    level: 'all',
    muted: false,
    source: 'channel',
  });

  // Solo el servidor: la fila del canal no cuenta.
  const forServer = await fetch(
    `${base}/notification-settings/effective?serverId=${serverId}`,
    request('GET'),
  );
  assert.deepEqual(await forServer.json(), {
    serverId,
    channelId: null,
    level: 'none',
    muted: false,
    source: 'server',
  });
  assert.deepEqual(calls.at(-1), ['find', userId, serverId, undefined, undefined]);

  const parentChannelId = randomUUID();
  for (const query of [
    '',
    '?serverId=nope',
    `?serverId=${serverId}&channelId=nope`,
    `?serverId=${serverId}&channelId=${channelId}&parentChannelId=nope`,
    `?serverId=${serverId}&parentChannelId=${parentChannelId}`,
  ]) {
    await assertProblemDetails(
      await fetch(`${base}/notification-settings/effective${query}`, request('GET')),
      {
        status: 400,
      },
    );
  }

  const notMember = fakeRepository({ member: false });
  const notMemberBase = await start(t, notMember.repository);
  await assertProblemDetails(
    await fetch(
      `${notMemberBase}/notification-settings/effective?serverId=${serverId}`,
      request('GET'),
    ),
    { status: 404, detail: 'server not found' },
  );
});

test('GET /notification-settings/effective of a thread uses the parent channel when the thread has no setting', async (t) => {
  const parentChannelId = randomUUID();
  const { repository, calls } = fakeRepository({
    found: { server: null, channel: null, parent: { level: null, muted: true } },
  });
  const base = await start(t, repository);
  const response = await fetch(
    `${base}/notification-settings/effective?serverId=${serverId}&channelId=${channelId}` +
      `&parentChannelId=${parentChannelId.toUpperCase()}`,
    request('GET'),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    serverId,
    channelId,
    level: 'none',
    muted: true,
    source: 'channel',
  });
  assert.deepEqual(calls.at(-1), ['find', userId, serverId, channelId, parentChannelId]);

  // La del hilo, si existe, gana; el servidor silenciado sigue siendo absoluto.
  const own = fakeRepository({
    found: {
      server: null,
      channel: { level: 'all', muted: false },
      parent: { level: null, muted: true },
    },
  });
  const ownBase = await start(t, own.repository);
  const ownResponse = await fetch(
    `${ownBase}/notification-settings/effective?serverId=${serverId}&channelId=${channelId}` +
      `&parentChannelId=${parentChannelId}`,
    request('GET'),
  );
  assert.equal(((await ownResponse.json()) as { level: string }).level, 'all');
});

test('notification-settings routes only accept their own methods', async (t) => {
  const base = await start(t, fakeRepository().repository);

  for (const [path, method, allow] of [
    ['/notification-settings', 'POST', 'GET'],
    ['/notification-settings/effective', 'PUT', 'GET'],
    [serverPath, 'GET', 'PUT, DELETE'],
    [serverPath, 'POST', 'PUT, DELETE'],
    [channelPath, 'PATCH', 'PUT, DELETE'],
  ] as const) {
    const response = await fetch(base + path, { method, headers: { 'x-user-id': userId } });
    await assertProblemDetails(response, { status: 405 });
    assert.equal(response.headers.get('allow'), allow, `${method} ${path}`);
  }
});

test('without the repository wired, the routes do not exist', async (t) => {
  const base = await start(t, null);
  await assertProblemDetails(await fetch(`${base}/notification-settings`, request('GET')), {
    status: 404,
    detail: 'route not found',
  });
});
