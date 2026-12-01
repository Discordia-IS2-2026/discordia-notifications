import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRealtimeNotifier, noopNotifier } from '../../src/realtime/notifier.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';

const userId = randomUUID();
const serverId = randomUUID();
const channelId = randomUUID();
const lastMessageAt = new Date('2026-09-30T12:00:00.000Z');

test('channel.activity goes to the server room, without message content', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const authorId = randomUUID();
  const lastMessageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';

  createRealtimeNotifier(io, logger).publish([
    { type: 'channel.activity', serverId, channelId, lastMessageId, lastMessageAt, authorId },
  ]);

  assert.deepEqual(calls, [
    [
      'emit',
      `server:${serverId}`,
      'channel.activity',
      {
        serverId,
        channelId,
        lastMessageId,
        lastMessageAt: '2026-09-30T12:00:00.000Z',
        authorId,
      },
    ],
  ]);
});

test('mention.received goes to the mentioned user room with ids, createdAt and notify only', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const mentionedId = randomUUID();
  const authorId = randomUUID();
  const messageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';
  const createdAt = new Date('2026-09-30T12:00:00.000Z');

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'mention.received',
      userId: mentionedId,
      serverId,
      channelId,
      messageId,
      authorId,
      createdAt,
      notify: true,
    },
    // Silenciado: se emite igual (cuenta para el badge), con notify: false.
    {
      type: 'mention.received',
      userId: mentionedId,
      serverId,
      channelId,
      messageId,
      authorId,
      createdAt,
      notify: false,
    },
  ]);

  const payload = {
    serverId,
    channelId,
    messageId,
    authorId,
    createdAt: '2026-09-30T12:00:00.000Z',
  };
  assert.deepEqual(calls, [
    ['emit', `user:${mentionedId}`, 'mention.received', { ...payload, notify: true }],
    ['emit', `user:${mentionedId}`, 'mention.received', { ...payload, notify: false }],
  ]);
});

test('channel.notification goes to the user room with ids only; settings updates too', () => {
  const { io, calls } = fakeIo();
  const notifier = createRealtimeNotifier(io, spyLogger().logger);
  const userId = randomUUID();
  const authorId = randomUUID();
  const messageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';
  const createdAt = new Date('2026-09-30T12:00:00.000Z');

  notifier.publish([
    { type: 'channel.notification', userId, serverId, channelId, messageId, authorId, createdAt },
  ]);
  notifier.settingsUpdated(userId, {
    scopeType: 'channel',
    scopeId: channelId,
    serverId,
    level: 'all',
    muted: false,
  });

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'channel.notification',
      { serverId, channelId, messageId, authorId, createdAt: '2026-09-30T12:00:00.000Z' },
    ],
    [
      'emit',
      `user:${userId}`,
      'notification_settings.updated',
      { scopeType: 'channel', scopeId: channelId, serverId, level: 'all', muted: false },
    ],
  ]);
});

test('membership effects join and leave the server room through the user room', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const revokedAt = new Date('2026-09-30T12:00:00.000Z');

  createRealtimeNotifier(io, logger).publish([
    { type: 'membership.joined', userId, serverId },
    { type: 'membership.left', userId, serverId, reason: 'BANNED', revokedAt },
    { type: 'server.closed', serverId },
  ]);

  // member.added sale ANTES del socketsJoin: solo lo reciben los que ya estaban.
  // member.removed y membership.revoked salen ANTES del socketsLeave: así el
  // propio usuario también recibe member.removed por la room del servidor.
  assert.deepEqual(calls, [
    ['emit', `server:${serverId}`, 'member.added', { serverId, userId }],
    ['socketsJoin', `user:${userId}`, `server:${serverId}`],
    ['emit', `server:${serverId}`, 'member.removed', { serverId, userId, reason: 'BANNED' }],
    [
      'emit',
      `user:${userId}`,
      'membership.revoked',
      { serverId, reason: 'BANNED', revokedAt: '2026-09-30T12:00:00.000Z' },
    ],
    ['socketsLeave', `user:${userId}`, `server:${serverId}`],
    // server.deleted sale ANTES de vaciar la room: si no, nadie lo recibiría.
    ['emit', `server:${serverId}`, 'server.deleted', { serverId }],
    ['socketsLeave', `server:${serverId}`, `server:${serverId}`],
  ]);
});

test('a failing membership emit still removes the sockets from the server room', () => {
  const { io, calls } = fakeIo();
  const { entries, logger } = spyLogger();
  const failingIo = {
    ...io,
    to: (room: string) => ({
      emit: () => {
        throw new Error(`redis adapter unavailable for ${room}`);
      },
    }),
  } as unknown as typeof io;

  createRealtimeNotifier(failingIo, logger).publish([
    { type: 'membership.left', userId, serverId, reason: 'LEFT', revokedAt: lastMessageAt },
  ]);

  assert.deepEqual(calls, [['socketsLeave', `user:${userId}`, `server:${serverId}`]]);
  assert.deepEqual(
    entries.filter(([level]) => level === 'warn').map(([, context]) => context.event),
    ['member.removed', 'membership.revoked'],
  );
});

test('a failing member.added emit still joins the sockets to the server room', () => {
  const { io, calls } = fakeIo();
  const { entries, logger } = spyLogger();
  const failingIo = {
    ...io,
    to: (room: string) => ({
      emit: () => {
        throw new Error(`redis adapter unavailable for ${room}`);
      },
    }),
  } as unknown as typeof io;

  createRealtimeNotifier(failingIo, logger).publish([
    { type: 'membership.joined', userId, serverId },
  ]);

  assert.deepEqual(calls, [['socketsJoin', `user:${userId}`, `server:${serverId}`]]);
  assert.deepEqual(
    entries.filter(([level]) => level === 'warn').map(([, context]) => context.event),
    ['member.added'],
  );
});

test('read_state.updated goes to the user room with the stored value', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const notifier = createRealtimeNotifier(io, logger);

  notifier.channelRead(userId, channelId, new Date('2026-09-30T12:34:56.789Z'), 2);
  notifier.allRead(userId, new Date('2026-09-30T13:00:00.000Z'));

  // ack-all no lleva mentionCount: "todo leído" deja en 0 todos los canales.
  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'read_state.updated',
      { channelId, lastReadAt: '2026-09-30T12:34:56.789Z', mentionCount: 2 },
    ],
    ['emit', `user:${userId}`, 'read_state.updated', { readAllAt: '2026-09-30T13:00:00.000Z' }],
  ]);
});

test('a failing emit is logged as warn with ids only and never throws', () => {
  const { io } = fakeIo({ fail: true });
  const { entries, logger } = spyLogger();
  const notifier = createRealtimeNotifier(io, logger);

  notifier.publish([
    {
      type: 'channel.activity',
      serverId,
      channelId,
      lastMessageId: randomUUID(),
      lastMessageAt,
      authorId: userId,
    },
    { type: 'membership.joined', userId, serverId },
  ]);
  notifier.channelRead(userId, channelId, lastMessageAt, 0);
  notifier.allRead(userId, lastMessageAt);

  assert.deepEqual(
    entries.map(([level, context]) => [level, context.event]),
    [
      ['warn', 'channel.activity'],
      ['warn', 'member.added'],
      ['warn', 'membership.joined'],
      ['warn', 'read_state.updated'],
      ['warn', 'read_state.updated'],
    ],
  );
  const allowed = new Set(['err', 'event', 'userId', 'serverId', 'channelId']);
  for (const [, context] of entries) {
    for (const key of Object.keys(context)) assert.ok(allowed.has(key), key);
  }
});

test('the noop notifier accepts every call', () => {
  noopNotifier.publish([{ type: 'server.closed', serverId }]);
  noopNotifier.channelRead(userId, channelId, lastMessageAt, 0);
  noopNotifier.allRead(userId, lastMessageAt);
});

test('server suspension changes go to the server room and keep the sockets in it', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();

  createRealtimeNotifier(io, logger).publish([
    { type: 'server.suspension', serverId, suspended: true },
    { type: 'server.suspension', serverId, suspended: false },
  ]);

  // Sin socketsLeave: los sockets tienen que seguir en la room para recibir la reactivación.
  assert.deepEqual(calls, [
    ['emit', `server:${serverId}`, 'server.suspended', { serverId }],
    ['emit', `server:${serverId}`, 'server.reactivated', { serverId }],
  ]);
});

test('server.updated goes only to that server room, with the snapshot and no room changes', () => {
  const { io, calls } = fakeIo();
  const { logger, entries } = spyLogger();
  const updatedAt = new Date('2026-10-29T15:00:00.000Z');

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'server.updated',
      serverId,
      name: 'Renamed',
      iconUrl: null,
      bannerUrl: 'https://media.test/discordia-media/server_banner/b.webp',
      updatedAt,
    },
  ]);

  assert.deepEqual(calls, [
    [
      'emit',
      `server:${serverId}`,
      'server.updated',
      {
        serverId,
        name: 'Renamed',
        iconUrl: null,
        bannerUrl: 'https://media.test/discordia-media/server_banner/b.webp',
        updatedAt: updatedAt.toISOString(),
      },
    ],
  ]);
  // Solo tipo de evento e ids en los logs: ni el nombre ni las URLs.
  assert.deepEqual(entries, [
    ['debug', { event: 'server.updated', serverId }, 'realtime event sent'],
  ]);
});

test('dm.activity goes only to the recipient room, with ids and createdAt', () => {
  const { io, calls } = fakeIo();
  const conversationId = randomUUID();
  const senderId = randomUUID();
  const messageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';

  createRealtimeNotifier(io, spyLogger().logger).publish([
    {
      type: 'dm.activity',
      userId,
      conversationId,
      senderId,
      messageId,
      createdAt: new Date('2026-10-20T12:00:00.000Z'),
    },
  ]);

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'dm.activity',
      { conversationId, senderId, messageId, createdAt: '2026-10-20T12:00:00.000Z' },
    ],
  ]);
});

test('dm_read_state.updated is the same payload from the ack and from an own DM', () => {
  const { io, calls } = fakeIo();
  const conversationId = randomUUID();
  const notifier = createRealtimeNotifier(io, spyLogger().logger);
  const lastReadAt = new Date('2026-10-20T12:00:00.000Z');

  notifier.directRead(userId, conversationId, lastReadAt, 1);
  notifier.publish([{ type: 'dm.read', userId, conversationId, lastReadAt, unreadCount: 0 }]);

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'dm_read_state.updated',
      { conversationId, lastReadAt: '2026-10-20T12:00:00.000Z', unreadCount: 1 },
    ],
    [
      'emit',
      `user:${userId}`,
      'dm_read_state.updated',
      { conversationId, lastReadAt: '2026-10-20T12:00:00.000Z', unreadCount: 0 },
    ],
  ]);
});

test('a failing DM emit is logged as warn with ids only and never throws', () => {
  const { io } = fakeIo({ fail: true });
  const { entries, logger } = spyLogger();
  const notifier = createRealtimeNotifier(io, logger);
  const conversationId = randomUUID();

  notifier.publish([
    {
      type: 'dm.activity',
      userId,
      conversationId,
      senderId: randomUUID(),
      messageId: randomUUID(),
      createdAt: lastMessageAt,
    },
  ]);
  notifier.directRead(userId, conversationId, lastMessageAt, 0);
  noopNotifier.directRead(userId, conversationId, lastMessageAt, 0);

  assert.deepEqual(
    entries.map(([level, context]) => [level, context.event]),
    [
      ['warn', 'dm.activity'],
      ['warn', 'dm_read_state.updated'],
    ],
  );
  for (const [, context] of entries) {
    assert.deepEqual(Object.keys(context).sort(), ['conversationId', 'err', 'event', 'userId']);
  }
});

test('report.created goes to each reviewer room only, with ids and no content', () => {
  const { io, calls } = fakeIo();
  const { logger, entries } = spyLogger();
  const [first, second] = [randomUUID(), randomUUID()];
  const reportId = randomUUID();
  const createdAt = new Date('2026-10-31T12:00:00.000Z');

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'report.created',
      reviewerIds: [first!, second!],
      serverId,
      reportId,
      targetType: 'MESSAGE',
      createdAt,
    },
  ]);

  const body = { serverId, reportId, targetType: 'MESSAGE', createdAt: createdAt.toISOString() };
  assert.deepEqual(calls, [
    ['emit', `user:${first}`, 'report.created', body],
    ['emit', `user:${second}`, 'report.created', body],
  ]);
  assert.deepEqual(entries, [
    [
      'debug',
      { event: 'report.created', userId: first, serverId, reportId },
      'realtime event sent',
    ],
    [
      'debug',
      { event: 'report.created', userId: second, serverId, reportId },
      'realtime event sent',
    ],
  ]);
});

test('report.resolved goes to each reviewer room with the closing status', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const reviewer = randomUUID();
  const resolvedBy = randomUUID();
  const reportId = randomUUID();
  const resolvedAt = new Date('2026-10-31T13:00:00.000Z');

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'report.resolved',
      reviewerIds: [reviewer],
      serverId,
      reportId,
      status: 'DISMISSED',
      resolvedBy,
      resolvedAt,
    },
  ]);

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${reviewer}`,
      'report.resolved',
      { serverId, reportId, status: 'DISMISSED', resolvedBy, resolvedAt: resolvedAt.toISOString() },
    ],
  ]);
});

test('channel.read_state is emitted as read_state.updated, the same payload as after an ack', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'channel.read_state',
      userId,
      channelId,
      lastReadAt: new Date('2026-12-01T09:00:00.000Z'),
      mentionCount: 1,
    },
  ]);

  assert.deepEqual(calls, [
    [
      'emit',
      `user:${userId}`,
      'read_state.updated',
      { channelId, lastReadAt: '2026-12-01T09:00:00.000Z', mentionCount: 1 },
    ],
  ]);
});

test('channel.activity with recipients goes to each user room, not the server room (H-06)', () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  const [ana, bruno] = [randomUUID(), randomUUID()];
  const lastMessageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';
  const authorId = randomUUID();

  createRealtimeNotifier(io, logger).publish([
    {
      type: 'channel.activity',
      serverId,
      channelId,
      lastMessageId,
      lastMessageAt,
      authorId,
      recipients: [ana, bruno],
    },
  ]);

  const payload = {
    serverId,
    channelId,
    lastMessageId,
    lastMessageAt: '2026-09-30T12:00:00.000Z',
    authorId,
  };
  assert.deepEqual(calls, [
    ['emit', `user:${ana}`, 'channel.activity', payload],
    ['emit', `user:${bruno}`, 'channel.activity', payload],
  ]);
});
