import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import type {
  HistoryRow,
  ReadStatesRepository,
  UnreadChannelRow,
} from '../../src/read-states/read-states.repository.js';
import { createVisibleChannelsFilter } from '../../src/read-states/visible-channels-filter.js';
import type { ChannelVisibility } from '../../src/visibility/channel-visibility.js';
import { spyLogger } from '../helpers/fake-io.js';

// H-06: GET /read-states y el historial no cuentan ni muestran lo que el usuario no ve.

const userId = randomUUID();
const serverId = randomUUID();
const [general, secret, secretThread] = [randomUUID(), randomUUID(), randomUUID()];
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

const row = (channelId: string, mentionCount: number, minute: number): UnreadChannelRow => ({
  serverId,
  channelId,
  lastMessageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
  lastMessageAt: at(minute),
  mentionCount,
});
const mention = (channelId: string, minute: number): HistoryRow => ({
  type: 'mention',
  createdAt: at(minute),
  cursorAt: at(minute).toISOString(),
  messageId: randomUUID(),
  read: false,
  serverId,
  channelId,
  authorId: randomUUID(),
  conversationId: null,
  senderId: null,
});

const repository = (rows: UnreadChannelRow[], history: HistoryRow[]): ReadStatesRepository => ({
  listUnread: async () => rows,
  listUnreadDirects: async () => [],
  ack: async () => ({ lastReadAt: at(0), mentionCount: 0 }),
  ackAll: async () => at(0),
  ackDirect: async () => null,
  listHistory: async () => history,
});

const start = async (
  t: test.TestContext,
  repo: ReadStatesRepository,
  visibility: ChannelVisibility,
) => {
  const { entries, logger } = spyLogger();
  const app: http.Server = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: repo,
    visibleChannels: createVisibleChannelsFilter({ visibility, logger }),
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
  const get = async <T>(path: string) =>
    (await (await fetch(base + path, { headers: { 'x-user-id': userId } })).json()) as T;
  return { get, entries };
};

type UnreadBody = { servers: Array<{ serverId: string; channels: Array<{ channelId: string }> }> };
type HistoryBody = { items: Array<{ channelId?: string }>; nextCursor: string | null };

const asked: string[][] = [];
/** Ve #general, no ve el canal privado ni su hilo. */
const seesGeneral: ChannelVisibility = {
  visibleUsers: async () => null,
  visibleChannels: async (_user, channelIds) => {
    asked.push([...channelIds]);
    return new Set(channelIds.filter((id) => id === general));
  },
};

test('GET /read-states leaves out channels (and threads) the user cannot see', async (t) => {
  asked.length = 0;
  const { get } = await start(
    t,
    repository([row(general, 0, 1), row(secret, 2, 2), row(secretThread, 1, 3)], []),
    seesGeneral,
  );
  const body = await get<UnreadBody>('/read-states');
  assert.deepEqual(
    body.servers.map((server) => server.channels.map((channel) => channel.channelId)),
    [[general]],
  );
  // Una sola consulta por GET, con todos los canales sin leer.
  assert.deepEqual(asked, [[general, secret, secretThread]]);
});

test('only a private channel unread: the server does not appear at all', async (t) => {
  const { get } = await start(t, repository([row(secret, 3, 1)], []), seesGeneral);
  assert.deepEqual((await get<UnreadBody>('/read-states')).servers, []);
});

test('the history leaves out mentions of channels the user cannot see', async (t) => {
  const { get } = await start(
    t,
    repository([], [mention(secret, 3), mention(general, 2), mention(secretThread, 1)]),
    seesGeneral,
  );
  const body = await get<HistoryBody>('/read-states/history');
  assert.deepEqual(
    body.items.map((item) => item.channelId),
    [general],
  );
});

test('servers down: fail-open (as before) and a throttled warning', async (t) => {
  const unknown: ChannelVisibility = {
    visibleUsers: async () => null,
    visibleChannels: async () => null,
  };
  const { get, entries } = await start(
    t,
    repository([row(general, 0, 1), row(secret, 2, 2)], [mention(secret, 1)]),
    unknown,
  );
  const unread = await get<UnreadBody>('/read-states');
  assert.deepEqual(
    unread.servers[0]?.channels.map((channel) => channel.channelId),
    [general, secret],
  );
  assert.equal((await get<HistoryBody>('/read-states/history')).items.length, 1);
  const warns = entries.filter(([level, , msg]) => level === 'warn' && msg?.includes('fail-open'));
  // Dos pedidos dentro del minuto: un solo warn.
  assert.equal(warns.length, 1);
});
