import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { filterVisibleMentions } from '../../src/consumers/messaging.consumer.js';
import type { MessageCreatedEvent, MessagingEvent } from '../../src/events/schemas.js';
import type { ChannelVisibility } from '../../src/visibility/channel-visibility.js';

// H-06: a quien no ve el canal no se le guarda la mención (ni historial ni contador).

const [author, ana, bruno, carla] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const channelId = randomUUID();
const created = (mentions: string[]): MessageCreatedEvent => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId,
  messageId: '6c3a1b40-9e7a-11f0-8de9-0242ac120002',
  authorId: author,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  mentions,
  serverId: randomUUID(),
});
const seenBy = (users: string[] | null) => {
  const asked: string[][] = [];
  const visibility: ChannelVisibility = {
    visibleUsers: async (_channel, userIds) => {
      asked.push([...userIds]);
      return users ? new Set(users) : null;
    },
    visibleChannels: async () => null,
  };
  return { visibility, asked };
};

test('drops the mentioned users that cannot see the channel (@everyone and roles arrive expanded)', async () => {
  const { visibility, asked } = seenBy([ana, carla]);
  // Como un @everyone: messaging manda a todos los miembros, autor incluido.
  const event = created([ana, bruno, carla, author]);
  const result = (await filterVisibleMentions(visibility)(event)) as MessageCreatedEvent;
  assert.deepEqual(result.mentions, [ana, carla]);
  // El autor no se consulta: su auto-mención nunca se guarda.
  assert.deepEqual(asked, [[ana, bruno, carla]]);
});

test('servers down: the mentions are kept as before (fail-open for storage)', async () => {
  const { visibility } = seenBy(null);
  const event = created([ana, bruno]);
  assert.equal(await filterVisibleMentions(visibility)(event), event);
});

test('no mentions, or another event: nothing to ask', async () => {
  const { visibility, asked } = seenBy([]);
  const event = created([author]);
  assert.equal(await filterVisibleMentions(visibility)(event), event);
  const dm = { type: 'dm.created' } as unknown as MessagingEvent;
  assert.equal(await filterVisibleMentions(visibility)(dm), dm);
  assert.deepEqual(asked, []);
});
