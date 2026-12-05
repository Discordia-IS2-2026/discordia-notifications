import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  parseHistoryQuery,
} from '../../src/read-states/history-query.dto.js';
import type { HistoryCursor } from '../../src/read-states/history-query.dto.js';
import type { HistoryPage, HistoryRow } from '../../src/read-states/read-states.repository.js';
import { assertProblemDetails } from '../helpers/problem-details.js';
import { unusedReadStates } from '../helpers/read-states.js';

const userId = randomUUID();
const messageId = '581d3c50-bccb-11f1-8de9-0242ac120002';
const cursor: HistoryCursor = { at: '2026-10-19T12:34:56.789123Z', type: 'mention', messageId };

const query = (search: string) => parseHistoryQuery(new URLSearchParams(search));

test('the cursor is opaque base64url and round-trips at, type and messageId', () => {
  const encoded = encodeHistoryCursor(cursor);

  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(encoded.includes(messageId), false);
  assert.deepEqual(decodeHistoryCursor(encoded), cursor);
  assert.deepEqual(decodeHistoryCursor(encodeHistoryCursor({ ...cursor, type: 'dm' })), {
    ...cursor,
    type: 'dm',
  });
  // El messageId se normaliza a minúsculas.
  assert.deepEqual(
    decodeHistoryCursor(encodeHistoryCursor({ ...cursor, messageId: messageId.toUpperCase() })),
    cursor,
  );
});

test('a cursor this service did not produce is rejected', () => {
  const encode = (raw: string) => Buffer.from(raw, 'utf8').toString('base64url');
  for (const value of [
    '',
    'not base64!',
    encode('2026-10-19T12:34:56.789123Z|mention'),
    encode(`2026-10-19T12:34:56.789123Z|reaction|${messageId}`),
    encode(`2026-10-19T12:34:56.789Z|mention|${messageId}`),
    encode(`2026-13-45T99:99:99.000000Z|mention|${messageId}`),
    encode('2026-10-19T12:34:56.789123Z|mention|not-a-uuid'),
    encode(`2026-10-19T12:34:56.789123Z|mention|${messageId}|extra`),
    'a'.repeat(300),
  ]) {
    assert.equal(decodeHistoryCursor(value), null, value);
  }
});

test('limit defaults to 20 and accepts 1 to 50', () => {
  assert.deepEqual(query(''), { limit: 20, cursor: null, types: ['mention', 'dm'] });
  assert.equal(query('limit=1').limit, 1);
  assert.equal(query('limit=50').limit, 50);
  assert.deepEqual(query(`limit=5&cursor=${encodeHistoryCursor(cursor)}`), {
    limit: 5,
    cursor,
    types: ['mention', 'dm'],
  });
});

test('types is opt-in: without it, mentions and DMs as always; ownership only when asked', () => {
  assert.deepEqual(query('types=ownership').types, ['ownership']);
  assert.deepEqual(query('types=mention,dm,ownership').types, ['mention', 'dm', 'ownership']);
  assert.deepEqual(query('types=dm').types, ['dm']);
  for (const search of [
    'types=',
    'types=reaction',
    'types=mention,mention',
    'types=mention,',
    'types=Ownership',
  ]) {
    assert.throws(
      () => query(search),
      {
        status: 400,
        detail: 'types must be a comma-separated list of mention, dm and ownership',
      },
      search,
    );
  }
});

test('an ownership cursor round-trips with the transferId in messageId', () => {
  const ownership = { ...cursor, type: 'ownership' as const };
  assert.deepEqual(decodeHistoryCursor(encodeHistoryCursor(ownership)), ownership);
});

test('an invalid limit or cursor is a bad request', () => {
  for (const search of [
    'limit=0',
    'limit=51',
    'limit=-1',
    'limit=2.5',
    'limit=abc',
    'limit=',
    'limit=1e1',
  ]) {
    assert.throws(
      () => query(search),
      { status: 400, detail: 'limit must be an integer between 1 and 50' },
      search,
    );
  }
  for (const search of ['cursor=', 'cursor=nope', `cursor=${messageId}`]) {
    assert.throws(() => query(search), { status: 400, detail: 'cursor is invalid' }, search);
  }
});

const mentionRow = (n: number): HistoryRow => ({
  type: 'mention',
  createdAt: new Date(Date.UTC(2026, 9, 19, 12, 0, 60 - n)),
  cursorAt: `2026-10-19T12:00:${String(60 - n).padStart(2, '0')}.000001Z`,
  messageId: `00000000-0000-1000-8000-00000000000${n}`,
  read: n % 2 === 0,
  serverId: 'server',
  channelId: 'channel',
  authorId: 'author',
  conversationId: null,
  senderId: null,
  kind: null,
  status: null,
  actorId: null,
  resolvedAt: null,
});
const dmRow: HistoryRow = {
  type: 'dm',
  createdAt: new Date(Date.UTC(2026, 9, 19, 11, 0)),
  cursorAt: '2026-10-19T11:00:00.000000Z',
  messageId: '00000000-0000-1000-8000-000000000009',
  read: false,
  serverId: null,
  channelId: null,
  authorId: null,
  conversationId: 'conversation',
  senderId: 'sender',
  kind: null,
  status: null,
  actorId: null,
  resolvedAt: null,
};
const ownershipRow: HistoryRow = {
  type: 'ownership',
  createdAt: new Date(Date.UTC(2026, 9, 19, 10, 0)),
  cursorAt: '2026-10-19T10:00:00.000000Z',
  messageId: '7a1c2c1e-6b1f-4c47-9d0c-1f2b3c4d5e6f',
  read: true,
  serverId: 'server',
  channelId: null,
  authorId: null,
  conversationId: null,
  senderId: null,
  kind: 'accepted',
  status: 'ACCEPTED',
  actorId: 'recipient',
  resolvedAt: new Date(Date.UTC(2026, 9, 19, 10, 0)),
};

const start = async (
  t: test.TestContext,
  rows: HistoryRow[],
  now = new Date('2026-10-19T15:00:00.000Z'),
) => {
  const pages: Array<[string, HistoryPage]> = [];
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: {
      ...unusedReadStates,
      listHistory: async (user, page) => {
        pages.push([user, page]);
        return rows.slice(0, page.limit);
      },
    },
    history: { days: 30, now: () => now },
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
  const get = (search = '', headers: Record<string, string> = { 'x-user-id': userId }) =>
    fetch(`${base}/read-states/history${search}`, { headers });
  return { get, pages, base };
};

test('GET /read-states/history asks for one extra row within the window and maps the items', async (t) => {
  const { get, pages } = await start(t, [mentionRow(1), dmRow]);

  const response = await get();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    items: [
      {
        id: `mention:${mentionRow(1).messageId}`,
        type: 'mention',
        createdAt: mentionRow(1).createdAt.toISOString(),
        read: false,
        serverId: 'server',
        channelId: 'channel',
        messageId: mentionRow(1).messageId,
        authorId: 'author',
      },
      {
        id: `dm:${dmRow.messageId}`,
        type: 'dm',
        createdAt: dmRow.createdAt.toISOString(),
        read: false,
        conversationId: 'conversation',
        messageId: dmRow.messageId,
        senderId: 'sender',
      },
    ],
    nextCursor: null,
  });
  assert.deepEqual(pages, [
    [
      userId,
      {
        since: new Date('2026-09-19T15:00:00.000Z'),
        limit: 21,
        after: null,
        types: ['mention', 'dm'],
      },
    ],
  ]);
});

test('GET /read-states/history?types=… passes the types and maps ownership items', async (t) => {
  const { get, pages } = await start(t, [ownershipRow]);

  const response = await get('?types=mention,dm,ownership');

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    items: [
      {
        id: `ownership:${ownershipRow.messageId}`,
        type: 'ownership',
        kind: 'accepted',
        createdAt: ownershipRow.createdAt.toISOString(),
        read: true,
        serverId: 'server',
        transferId: ownershipRow.messageId,
        actorId: 'recipient',
        status: 'ACCEPTED',
        resolvedAt: ownershipRow.createdAt.toISOString(),
      },
    ],
    nextCursor: null,
  });
  assert.deepEqual(pages[0]?.[1].types, ['mention', 'dm', 'ownership']);
  await assertProblemDetails(await get('?types=nope'), { status: 400 });
});

test('a full page returns the cursor of its last item, which the next request decodes', async (t) => {
  const rows = [mentionRow(1), mentionRow(2), mentionRow(3)];
  const { get, pages } = await start(t, rows);

  const first = (await (await get('?limit=2')).json()) as {
    items: Array<{ id: string }>;
    nextCursor: string;
  };

  assert.deepEqual(
    first.items.map((item) => item.id),
    [`mention:${rows[0]!.messageId}`, `mention:${rows[1]!.messageId}`],
  );
  assert.deepEqual(decodeHistoryCursor(first.nextCursor), {
    at: rows[1]!.cursorAt,
    type: 'mention',
    messageId: rows[1]!.messageId,
  });

  await get(`?limit=2&cursor=${first.nextCursor}`);
  assert.deepEqual(pages[1]?.[1].after, decodeHistoryCursor(first.nextCursor));
  assert.equal(pages[1]?.[1].limit, 3);
});

test('GET /read-states/history validates method, identity and query before the repository', async (t) => {
  const { get, pages, base } = await start(t, []);

  await assertProblemDetails(await get('', {}), { status: 401 });
  await assertProblemDetails(await get('?limit=0'), {
    status: 400,
    detail: 'limit must be an integer between 1 and 50',
  });
  await assertProblemDetails(await get('?cursor=nope'), {
    status: 400,
    detail: 'cursor is invalid',
  });
  const post = await fetch(`${base}/read-states/history`, {
    method: 'POST',
    headers: { 'x-user-id': userId },
  });
  await assertProblemDetails(post, { status: 405 });
  assert.equal(post.headers.get('allow'), 'GET');
  // 401 antes que 400: sin identidad no se mira la query.
  await assertProblemDetails(await get('?limit=0', {}), { status: 401 });
  assert.deepEqual(pages, []);
});

test('an empty history is { items: [], nextCursor: null }', async (t) => {
  const { get } = await start(t, []);

  assert.deepEqual(await (await get()).json(), { items: [], nextCursor: null });
});
