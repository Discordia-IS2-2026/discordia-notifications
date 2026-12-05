import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { createRealtimeNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';
import { assertProblemDetails } from '../helpers/problem-details.js';
import { unusedReadStates } from '../helpers/read-states.js';

const userId = randomUUID();
const ownerId = randomUUID();
const serverId = randomUUID();
const transferId = randomUUID();

test('ownership_transfer.updated goes to each user room with its own unread count', () => {
  const { io, calls } = fakeIo();

  createRealtimeNotifier(io, spyLogger().logger).publish([
    {
      type: 'ownership_transfer.updated',
      transferId,
      serverId,
      status: 'CANCELLED',
      reason: 'RECIPIENT_LEFT',
      notices: [
        { userId, unreadCount: 0 },
        { userId: ownerId, unreadCount: 2 },
      ],
    },
  ]);

  const payload = { transferId, serverId, status: 'CANCELLED', reason: 'RECIPIENT_LEFT' };
  assert.deepEqual(calls, [
    ['emit', `user:${userId}`, 'ownership_transfer.updated', { ...payload, unreadCount: 0 }],
    ['emit', `user:${ownerId}`, 'ownership_transfer.updated', { ...payload, unreadCount: 2 }],
  ]);
});

test('ownership_transfer.read_state goes to the user room; a failing emit only warns', () => {
  const { io, calls } = fakeIo();
  createRealtimeNotifier(io, spyLogger().logger).publish([
    { type: 'ownership_transfer.read', userId, unreadCount: 0 },
  ]);
  assert.deepEqual(calls, [
    ['emit', `user:${userId}`, 'ownership_transfer.read_state', { unreadCount: 0 }],
  ]);

  const failing = fakeIo({ fail: true });
  const { entries, logger } = spyLogger();
  createRealtimeNotifier(failing.io, logger).publish([
    { type: 'ownership_transfer.read', userId, unreadCount: 0 },
  ]);
  assert.equal(entries[0]?.[0], 'warn');
  assert.deepEqual(entries[0]?.[1].event, 'ownership_transfer.read_state');
});

const start = async (t: test.TestContext, unread = 3) => {
  const acked: string[] = [];
  const published: RealtimeEffect[] = [];
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    publish: (effects) => published.push(...effects),
  };
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: {
      ...unusedReadStates,
      countUnreadOwnershipTransfers: async () => unread,
      ackOwnershipTransfers: async (user) => {
        acked.push(user);
        return 0;
      },
    },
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
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  return { base, acked, published };
};

test('GET /read-states/ownership-transfers returns the unread count, private and uncached', async (t) => {
  const { base } = await start(t, 3);

  const response = await fetch(`${base}/read-states/ownership-transfers`, {
    headers: { 'x-user-id': userId },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { unreadCount: 3 });
});

test('POST /read-states/ownership-transfers/ack marks them read and tells the other tabs', async (t) => {
  const { base, acked, published } = await start(t);

  const response = await fetch(`${base}/read-states/ownership-transfers/ack`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });

  assert.equal(response.status, 204);
  assert.deepEqual(acked, [userId]);
  assert.deepEqual(published, [{ type: 'ownership_transfer.read', userId, unreadCount: 0 }]);
});

test('the ownership routes validate method and identity, and are not taken as a channel ack', async (t) => {
  const { base, acked } = await start(t);

  await assertProblemDetails(await fetch(`${base}/read-states/ownership-transfers`), {
    status: 401,
  });
  const post = await fetch(`${base}/read-states/ownership-transfers`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });
  await assertProblemDetails(post, { status: 405 });
  assert.equal(post.headers.get('allow'), 'GET');
  const get = await fetch(`${base}/read-states/ownership-transfers/ack`, {
    headers: { 'x-user-id': userId },
  });
  await assertProblemDetails(get, { status: 405 });
  assert.equal(get.headers.get('allow'), 'POST');
  await assertProblemDetails(
    await fetch(`${base}/read-states/ownership-transfers/ack`, { method: 'POST' }),
    { status: 401 },
  );
  assert.deepEqual(acked, []);
});
