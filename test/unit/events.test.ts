import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseMessagingEvent, parseServersEvent } from '../../src/events/parse.js';

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

// Misma forma que serializeEvent de discordia-servers: payload en la raíz y en `payload`.
const serversMessage = (
  type: string,
  payload: Record<string, unknown>,
  eventId = randomUUID(),
) => ({
  ...payload,
  eventId,
  type,
  occurredAt: '2026-09-30T12:00:00.000Z',
  payload,
});

const serverId = randomUUID();
const userId = randomUUID();
const channelId = randomUUID();
// timeuuid (v1) como los de Cassandra.
const messageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';

const validServersEvents = {
  'membership.added': {
    membershipId: randomUUID(),
    serverId,
    userId,
    joinedAt: '2026-09-30T10:00:00.000Z',
  },
  'membership.revoked': {
    membershipId: randomUUID(),
    serverId,
    userId,
    revokedAt: '2026-09-30T11:00:00.000Z',
    reason: 'LEFT',
  },
  'server.deleted': { serverId, deletedBy: userId, deletedAt: '2026-09-30T12:00:00.000Z' },
  'channel.deleted': {
    serverId,
    channelId,
    deletedBy: userId,
    deletedAt: '2026-09-30T12:00:00.000Z',
  },
  // Mismo payload que publica discordia-servers (reason y channelIds se descartan).
  'server.suspended': {
    serverId,
    suspensionId: randomUUID(),
    suspendedBy: userId,
    suspendedAt: '2026-10-16T12:00:00.000Z',
    reason: 'denuncia',
    channelIds: [channelId],
  },
  'server.reactivated': {
    serverId,
    suspensionId: randomUUID(),
    reactivatedBy: userId,
    reactivatedAt: '2026-10-16T13:00:00.000Z',
  },
  // Mismo payload que publica discordia-servers (SCRUM-53).
  'server.updated': {
    serverId,
    name: 'Renamed',
    iconUrl: 'https://discordia-api.duckdns.org/discordia-media/server_icon/a.png',
    bannerUrl: null,
    changedFields: ['name', 'iconUrl'],
    updatedBy: userId,
    updatedAt: '2026-10-29T15:00:00.000Z',
  },
  'report.created': {
    reportId: randomUUID(),
    serverId,
    targetType: 'MESSAGE',
    reviewerIds: [userId],
    createdAt: '2026-10-31T12:00:00.000Z',
  },
  'report.resolved': {
    reportId: randomUUID(),
    serverId,
    status: 'DISMISSED',
    resolvedBy: userId,
    reviewerIds: [userId],
    resolvedAt: '2026-10-31T13:00:00.000Z',
  },
  'ownership.transfer.requested': {
    transferId: randomUUID(),
    serverId,
    fromOwnerId: userId,
    toUserId: randomUUID(),
    requestedAt: '2026-12-05T12:00:00.000Z',
  },
  'ownership.transfer.rejected': {
    transferId: randomUUID(),
    serverId,
    fromOwnerId: userId,
    toUserId: randomUUID(),
    requestedAt: '2026-12-05T12:00:00.000Z',
    resolvedAt: '2026-12-05T12:05:00.000Z',
  },
  'ownership.transfer.cancelled': {
    transferId: randomUUID(),
    serverId,
    fromOwnerId: userId,
    toUserId: randomUUID(),
    requestedAt: '2026-12-05T12:00:00.000Z',
    resolvedAt: '2026-12-05T12:05:00.000Z',
    reason: 'RECIPIENT_LEFT',
  },
  // Mismo payload que ya publicaba servers, más requestedAt (nuevo).
  'ownership.transferred': {
    transferId: randomUUID(),
    serverId,
    previousOwnerId: userId,
    newOwnerId: randomUUID(),
    transferredAt: '2026-12-05T12:05:00.000Z',
    requestedAt: '2026-12-05T12:00:00.000Z',
  },
} as const;

for (const [type, payload] of Object.entries(validServersEvents)) {
  test(`parses a valid ${type} from the payload field`, () => {
    const eventId = randomUUID();
    const result = parseServersEvent(type, json(serversMessage(type, payload, eventId)));

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.event.eventId, eventId);
    assert.equal(result.event.type, type);
    assert.equal(result.event.payload.serverId, serverId);
    for (const [key, value] of Object.entries(result.event.payload)) {
      if (value instanceof Date) {
        assert.equal(value.toISOString(), payload[key as keyof typeof payload], key);
      }
    }
  });
}

test('servers events read business data from payload, never from the root copy', () => {
  const payload = validServersEvents['membership.added'];
  const message = {
    ...serversMessage('membership.added', payload),
    serverId: 'root-copy-is-ignored',
    userId: 42,
  };

  const result = parseServersEvent('membership.added', json(message));

  assert.equal(result.ok, true);
  if (!result.ok || result.event.type !== 'membership.added') return;
  assert.deepEqual(result.event.payload, {
    serverId,
    userId,
    joinedAt: new Date(payload.joinedAt),
  });
});

// reason se valida como string libre: un motivo nuevo de servers no debe mandar el evento a la DLQ.
for (const reason of ['BANNED', 'SOME_FUTURE_REASON', undefined]) {
  test(`membership.revoked keeps reason ${String(reason)} without rejecting the event`, () => {
    const payload: Record<string, unknown> = {
      ...validServersEvents['membership.revoked'],
      reason,
    };
    if (reason === undefined) delete payload.reason;

    const result = parseServersEvent(
      'membership.revoked',
      json(serversMessage('membership.revoked', payload)),
    );

    assert.equal(result.ok, true);
    if (!result.ok || result.event.type !== 'membership.revoked') return;
    assert.equal(result.event.payload.reason, reason);
  });
}

test('servers events without the payload envelope are rejected', () => {
  const { payload, ...flat } = serversMessage(
    'channel.deleted',
    validServersEvents['channel.deleted'],
  );
  assert.ok(payload);

  const result = parseServersEvent('channel.deleted', json(flat));

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /payload: invalid_type/);
  assert.equal(result.eventId, flat.eventId);
});

const invalidServersCases: Array<[string, string, unknown, RegExp]> = [
  [
    'eventId that is not a uuid',
    'server.deleted',
    { ...serversMessage('server.deleted', validServersEvents['server.deleted']), eventId: 'x' },
    /eventId: invalid_format/,
  ],
  [
    'type that does not match the routing key',
    'server.deleted',
    serversMessage('channel.deleted', validServersEvents['channel.deleted']),
    /type: invalid_value/,
  ],
  [
    'missing userId',
    'membership.added',
    serversMessage('membership.added', { serverId, joinedAt: '2026-09-30T10:00:00.000Z' }),
    /payload\.userId: invalid_type/,
  ],
  [
    'timestamp without a timezone',
    'membership.revoked',
    serversMessage('membership.revoked', { serverId, userId, revokedAt: '2026-09-30 11:00' }),
    /payload\.revokedAt: invalid_format/,
  ],
  [
    'channelId that is not a uuid',
    'channel.deleted',
    serversMessage('channel.deleted', {
      serverId,
      channelId: 'general',
      deletedAt: '2026-09-30T12:00:00.000Z',
    }),
    /payload\.channelId: invalid_format/,
  ],
  ['a JSON array', 'server.deleted', [], /\(root\): invalid_type/],
];

for (const [name, routingKey, body, reason] of invalidServersCases) {
  test(`rejects a servers event with ${name}`, () => {
    const result = parseServersEvent(routingKey, json(body));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, reason);
  });
}

test('rejects bodies that are not JSON and unknown routing keys', () => {
  assert.deepEqual(parseServersEvent('server.deleted', Buffer.from('{not json')), {
    ok: false,
    reason: 'body is not valid JSON',
  });
  assert.deepEqual(parseServersEvent('server.created', json({})), {
    ok: false,
    reason: 'unknown event type "server.created"',
  });
  // Claves heredadas de Object.prototype no cuentan como tipos conocidos.
  assert.equal(parseServersEvent('toString', json({})).ok, false);
  assert.equal(parseMessagingEvent('message.updated', json({})).ok, false);
});

const messageCreated = (overrides: Record<string, unknown> = {}) => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId,
  bucket: 202609,
  messageId,
  authorId: userId,
  content: 'texto privado',
  edited: false,
  deleted: false,
  createdAt: '2026-09-30T12:34:56.789Z',
  clientMsgId: randomUUID(),
  ...overrides,
});

test('parses a flat message.created and drops content and unused fields', () => {
  const body = messageCreated();

  const result = parseMessagingEvent('message.created', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event, {
    eventId: body.eventId,
    type: 'message.created',
    channelId,
    messageId,
    authorId: userId,
    createdAt: new Date('2026-09-30T12:34:56.789Z'),
    mentions: [],
  });
  assert.equal('content' in result.event, false);
});

test('message.created keeps mentions as a structured list and drops content', () => {
  const mentioned = randomUUID();
  const body = messageCreated({ mentions: [mentioned, mentioned] });

  const result = parseMessagingEvent('message.created', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event.mentions, [mentioned, mentioned]);
  assert.equal('content' in result.event, false);
});

test('message.created accepts mentionedRoles and fan-out keeps using mentions', () => {
  // CA2: messaging expande el rol a sus miembros en `mentions`; notifications no
  // necesita el rol para el fan-out y lo descarta al parsear (no se persiste).
  const mentioned = randomUUID();
  const role = randomUUID();
  const body = messageCreated({ mentions: [mentioned], mentionedRoles: [role] });

  const result = parseMessagingEvent('message.created', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event.mentions, [mentioned]);
  assert.equal('mentionedRoles' in result.event, false);
});

test('message.created accepts mentionsEveryone and fan-out keeps using expanded mentions (CA3)', () => {
  const mentioned = randomUUID();
  const body = messageCreated({ mentions: [mentioned], mentionsEveryone: true });

  const result = parseMessagingEvent('message.created', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event.mentions, [mentioned]);
  assert.equal(result.event.mentionsEveryone, true);
});

test('message.created defaults mentions to [] when messaging does not send it', () => {
  const result = parseMessagingEvent('message.created', json(messageCreated()));
  assert.equal(result.ok && result.event.mentions.length, 0);
});

test('message.created accepts an optional serverId', () => {
  const withServer = parseMessagingEvent('message.created', json(messageCreated({ serverId })));
  assert.equal(withServer.ok && withServer.event.serverId, serverId);

  const withNull = parseMessagingEvent('message.created', json(messageCreated({ serverId: null })));
  assert.equal(withNull.ok && withNull.event.serverId, null);

  const invalid = parseMessagingEvent('message.created', json(messageCreated({ serverId: 'x' })));
  assert.equal(invalid.ok, false);
});

test('message.created accepts an optional parentChannelId (only threads have it)', () => {
  const parentChannelId = randomUUID();
  const inThread = parseMessagingEvent(
    'message.created',
    json(messageCreated({ serverId, parentChannelId })),
  );
  assert.equal(inThread.ok && inThread.event.parentChannelId, parentChannelId);

  // Sin el campo (fuera de un hilo, o un messaging viejo), el evento es el de siempre.
  const without = parseMessagingEvent('message.created', json(messageCreated({ serverId })));
  assert.equal(without.ok, true);
  assert.equal(without.ok && 'parentChannelId' in without.event, false);

  const invalid = parseMessagingEvent(
    'message.created',
    json(messageCreated({ parentChannelId: 'general' })),
  );
  assert.equal(invalid.ok, false);
});

const invalidMessagingCases: Array<[string, Record<string, unknown>, RegExp]> = [
  ['missing channelId', { channelId: undefined }, /channelId: invalid_type/],
  ['messageId that is not a uuid', { messageId: '123' }, /messageId: invalid_format/],
  ['authorId as a number', { authorId: 7 }, /authorId: invalid_type/],
  ['createdAt that is not ISO 8601', { createdAt: 'yesterday' }, /createdAt: invalid_format/],
  ['mentions with a non-uuid', { mentions: ['nope'] }, /mentions\.0: invalid_format/],
  ['mentions that is not an array', { mentions: 'nope' }, /mentions: invalid_type/],
  ['wrong type', { type: 'message.deleted' }, /type: invalid_value/],
];

for (const [name, overrides, reason] of invalidMessagingCases) {
  test(`rejects a message.created with ${name}`, () => {
    const result = parseMessagingEvent('message.created', json(messageCreated(overrides)));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, reason);
      assert.doesNotMatch(result.reason, /texto privado/);
    }
  });
}

test('server.suspended never keeps the staff reason nor the channel list', () => {
  const result = parseServersEvent(
    'server.suspended',
    json(serversMessage('server.suspended', validServersEvents['server.suspended'])),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event.payload, {
    serverId,
    suspendedAt: new Date('2026-10-16T12:00:00.000Z'),
  });
});

test('server.updated keeps the current snapshot and drops changedFields and updatedBy', () => {
  const result = parseServersEvent(
    'server.updated',
    json(serversMessage('server.updated', validServersEvents['server.updated'])),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event.payload, {
    serverId,
    name: 'Renamed',
    iconUrl: 'https://discordia-api.duckdns.org/discordia-media/server_icon/a.png',
    bannerUrl: null,
    updatedAt: new Date('2026-10-29T15:00:00.000Z'),
  });
});

test('server.updated without a valid snapshot goes to the DLQ path', () => {
  const valid = validServersEvents['server.updated'];
  for (const [payload, path] of [
    [{ ...valid, name: '' }, /payload\.name/],
    [{ ...valid, iconUrl: undefined }, /payload\.iconUrl/],
    [{ ...valid, bannerUrl: 3 }, /payload\.bannerUrl/],
    [{ ...valid, updatedAt: 'yesterday' }, /payload\.updatedAt/],
  ] as const) {
    const result = parseServersEvent(
      'server.updated',
      json(serversMessage('server.updated', payload)),
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, path);
  }
});

const dmCreated = (overrides: Record<string, unknown> = {}) => ({
  eventId: randomUUID(),
  type: 'dm.created',
  conversationId: randomUUID(),
  messageId,
  senderId: userId,
  recipientId: randomUUID(),
  createdAt: '2026-10-20T12:00:00.000Z',
  ...overrides,
});

test('parses dm.created with exactly the contract fields', () => {
  const body = dmCreated();

  const result = parseMessagingEvent('dm.created', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event, {
    eventId: body.eventId,
    type: 'dm.created',
    conversationId: body.conversationId,
    messageId,
    senderId: userId,
    recipientId: body.recipientId,
    createdAt: new Date('2026-10-20T12:00:00.000Z'),
  });
});

test('dm.created drops content and any extra field', () => {
  const result = parseMessagingEvent(
    'dm.created',
    json(dmCreated({ content: 'texto privado', message: { content: 'x' }, edited: false })),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal('content' in result.event, false);
  assert.equal('message' in result.event, false);
  assert.equal('edited' in result.event, false);
});

test('dm.created with senderId === recipientId is rejected (case-insensitive)', () => {
  const result = parseMessagingEvent(
    'dm.created',
    json(dmCreated({ senderId: userId, recipientId: userId.toUpperCase() })),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /recipientId: custom/);
});

test('dm.created without a required field or with a bad timestamp is rejected', () => {
  for (const field of ['conversationId', 'messageId', 'senderId', 'recipientId', 'createdAt']) {
    const body: Record<string, unknown> = dmCreated();
    delete body[field];
    assert.equal(parseMessagingEvent('dm.created', json(body)).ok, false, field);
  }
  assert.equal(parseMessagingEvent('dm.created', json(dmCreated({ createdAt: 'ayer' }))).ok, false);
});

test('other DM events are unknown to the messaging parser (they carry content)', () => {
  for (const type of ['dm.updated', 'dm.deleted', 'dm.reaction.added', 'dm.reaction.removed']) {
    const result = parseMessagingEvent(type, json(dmCreated({ type })));
    assert.equal(result.ok, false, type);
    if (!result.ok) assert.match(result.reason, /unknown event type/);
  }
});

test('report events drop anything that is not an id (reason, content)', () => {
  const payload = { ...validServersEvents['report.created'], reason: 'insultos', content: 'x' };
  const result = parseServersEvent(
    'report.created',
    json(serversMessage('report.created', payload)),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(Object.keys(result.event.payload).sort(), [
    'createdAt',
    'reportId',
    'reviewerIds',
    'serverId',
    'targetType',
  ]);
});

test('report events without valid reviewer ids go to the DLQ path', () => {
  for (const reviewerIds of [undefined, 'all', ['not-a-uuid']]) {
    const payload = { ...validServersEvents['report.created'], reviewerIds };
    const result = parseServersEvent(
      'report.created',
      json(serversMessage('report.created', payload)),
    );
    assert.equal(result.ok, false, JSON.stringify(reviewerIds));
  }
  const resolved = { ...validServersEvents['report.resolved'], status: 'PENDING' };
  assert.equal(
    parseServersEvent('report.resolved', json(serversMessage('report.resolved', resolved))).ok,
    false,
  );
});

test('parses message.deleted keeping only ids (content, deletedBy and byModerator are dropped)', () => {
  const body = {
    eventId: randomUUID(),
    type: 'message.deleted',
    channelId,
    bucket: 202612,
    messageId,
    authorId: userId,
    deletedBy: randomUUID(),
    byModerator: true,
    content: '',
    edited: false,
    deleted: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    serverId,
  };

  const result = parseMessagingEvent('message.deleted', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event, {
    eventId: body.eventId,
    type: 'message.deleted',
    channelId,
    messageId,
    serverId,
  });

  const withoutServer = parseMessagingEvent(
    'message.deleted',
    json({ ...body, serverId: undefined }),
  );
  assert.equal(withoutServer.ok, true);
  assert.equal(
    parseMessagingEvent('message.deleted', json({ ...body, messageId: 'nope' })).ok,
    false,
  );
});
