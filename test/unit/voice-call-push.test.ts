import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createEventProcessor, projectVoiceEvent } from '../../src/consumers/event-processor.js';
import type { TransactionalDb } from '../../src/consumers/event-processor.js';
import { VOICE_QUEUE, VOICE_ROUTING_KEYS } from '../../src/consumers/voice.consumer.js';
import { parseVoiceEvent } from '../../src/events/parse.js';
import type { Tx } from '../../src/projections/projections.js';
import type { ExpoPushContent, ExpoPushSender } from '../../src/push/expo-push-sender.js';
import { createPushNotifier } from '../../src/push/notifier.js';
import type { PushNotifier } from '../../src/push/notifier.js';
import { buildExpoPushData, buildPushPayload } from '../../src/push/payload.js';
import type { PushEffect } from '../../src/push/payload.js';
import type { ExpoPushTarget, PushTarget, WebPushTarget } from '../../src/push/push.repository.js';
import type { PushSender } from '../../src/push/web-push-sender.js';
import { spyLogger } from '../helpers/fake-io.js';

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

const callerId = randomUUID();
const calleeId = randomUUID();
const callId = randomUUID();
const conversationId = randomUUID();
const NOW = Date.parse('2026-11-06T12:00:00.000Z');
const expiresAt = new Date(NOW + 30_000).toISOString();

// Misma forma que publica discordia-voice (src/call-service.ts → publish): { eventId, type,
// occurredAt, to, payload }. `caller` (nombre y avatar) existe en el evento pero no se consume.
const callIncoming = (
  overrides: Record<string, unknown> = {},
  payload: Record<string, unknown> = {},
) => ({
  eventId: randomUUID(),
  type: 'call.incoming',
  occurredAt: '2026-11-06T12:00:00.000Z',
  to: [calleeId],
  payload: {
    callId,
    conversationId,
    callerId,
    calleeId,
    caller: { name: 'Franco', avatarUrl: null },
    expiresAt,
    ...payload,
  },
  ...overrides,
});

const call: PushEffect = { type: 'call', userId: calleeId, callId, conversationId, expiresAt };

test('the voice consumer listens only to call.incoming on its own queue', () => {
  assert.equal(VOICE_QUEUE, 'discordia-notifications.voice');
  assert.deepEqual([...VOICE_ROUTING_KEYS], ['call.incoming']);
});

test('parses call.incoming with exactly the fields it needs (no caller name nor avatar)', () => {
  const body = callIncoming();

  const result = parseVoiceEvent('call.incoming', json(body));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event, {
    eventId: body.eventId,
    type: 'call.incoming',
    payload: { callId, conversationId, callerId, calleeId, expiresAt: new Date(expiresAt) },
  });
  assert.equal('caller' in result.event.payload, false);
});

test('call.incoming is rejected when malformed, with the reason and eventId but no values', () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, RegExp]> = [
    [{}, { callId: 'no-es-uuid' }, /payload\.callId/],
    [{}, { calleeId: undefined }, /payload\.calleeId/],
    [{}, { expiresAt: 'mañana' }, /payload\.expiresAt/],
    [{}, { callerId: calleeId.toUpperCase() }, /payload\.calleeId: custom/],
  ];
  for (const [overrides, payload, reason] of cases) {
    const body = callIncoming(overrides, payload);
    const result = parseVoiceEvent('call.incoming', json(body));
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.match(result.reason, reason);
    assert.equal(result.eventId, body.eventId);
    assert.equal(result.reason.includes('Franco'), false);
  }
});

test('other voice event types are not consumed', () => {
  for (const type of ['call.accepted', 'call.ended', 'participant.joined']) {
    const result = parseVoiceEvent(type, json(callIncoming({ type })));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /unknown event type/);
  }
  const mismatch = parseVoiceEvent('call.incoming', json(callIncoming({ type: 'call.ended' })));
  assert.equal(mismatch.ok, false);
});

test('call.incoming projects one push for the callee and no realtime effect', async () => {
  const parsed = parseVoiceEvent('call.incoming', json(callIncoming()));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const result = await projectVoiceEvent({} as Tx, parsed.event);

  assert.deepEqual(result, { changed: 1, effects: [], push: [call] });
});

test('the processor pushes only once: a redelivered call.incoming is a duplicate', async () => {
  const published: PushEffect[][] = [];
  const push: PushNotifier = {
    publish: (effects) => void published.push([...effects]),
    drain: async () => undefined,
  };
  let claims = 1;
  const db = {
    $transaction: async <T>(fn: (tx: Tx) => Promise<T>) =>
      fn({ $executeRaw: async () => claims-- } as unknown as Tx),
  } as unknown as TransactionalDb;
  const parsed = parseVoiceEvent('call.incoming', json(callIncoming()));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const process = createEventProcessor(db, projectVoiceEvent, undefined, push);

  assert.equal(await process(parsed.event), 'applied');
  assert.equal(await process(parsed.event), 'duplicate');

  assert.deepEqual(published, [[call]]);
});

test('the call payload is generic: no names, a call tag and the DM route', () => {
  assert.deepEqual(buildPushPayload(call, 1), {
    type: 'call',
    title: 'Llamada entrante',
    body: 'Te están llamando por un chat directo',
    tag: `call:${callId}`,
    url: `/messages/${conversationId}`,
    callId,
    conversationId,
    expiresAt,
  });
  assert.deepEqual(buildExpoPushData(call), { type: 'call', callId, conversationId, expiresAt });
  assert.equal('url' in buildExpoPushData(call), false);
});

const web = (n = 1): WebPushTarget => ({
  id: randomUUID(),
  kind: 'web',
  endpoint: `https://push.example.com/send/secret-token-${n}`,
  p256dh: `p256dh-key-${n}`,
  auth: `auth-key-${n}`,
});
const device = (n = 1): ExpoPushTarget => ({
  id: randomUUID(),
  kind: 'expo',
  token: `ExponentPushToken[device-${n}]`,
  platform: 'android',
});

const setup = (targets: PushTarget[], now = NOW, unread = 0) => {
  const sent: Array<{ target: PushTarget; payload: unknown; ttl: number }> = [];
  const batches: Array<{ targets: readonly ExpoPushTarget[]; content: ExpoPushContent }> = [];
  const counted: string[] = [];
  const sender: PushSender = {
    send: async (target, payload, { ttl }) => {
      sent.push({ target, payload: JSON.parse(payload), ttl });
    },
  };
  const expo: ExpoPushSender = {
    send: async (to, content) => {
      batches.push({ targets: to, content });
    },
    close: () => undefined,
  };
  const { logger } = spyLogger();
  const notifier = createPushNotifier({
    repository: {
      listTargets: async () => targets,
      deleteTarget: async () => undefined,
      unreadMentions: async () => {
        counted.push('mentions');
        return 0;
      },
      unreadDirectMessages: async () => {
        counted.push('directs');
        return unread;
      },
      channelUnread: async () => {
        counted.push('channel');
        return false;
      },
    },
    sender,
    expo,
    logger,
    now: () => now,
  });
  const run = async (effect: PushEffect) => {
    notifier.publish([effect]);
    await notifier.drain();
  };
  return { run, sent, batches, counted };
};

test('a ringing call goes to browsers and devices without any unread count, with a TTL of what is left of the ring', async () => {
  const browser = web();
  const phone = device();
  const { run, sent, batches, counted } = setup([browser, phone], NOW + 5_000);

  await run(call);

  assert.deepEqual(counted, [], 'a call has no unread count to check');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.target.id, browser.id);
  assert.equal(sent[0]?.ttl, 25);
  assert.deepEqual(sent[0]?.payload, buildPushPayload(call, 1));
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.targets[0]?.id, phone.id);
  assert.deepEqual(batches[0]?.content, {
    title: 'Llamada entrante',
    body: 'Te están llamando por un chat directo',
    data: buildExpoPushData(call),
    ttl: 25,
  });
});

test('the TTL of a call is never above the default nor below one second', async () => {
  const fresh = setup([web()], NOW - 60 * 60_000);
  await fresh.run(call);
  assert.equal(fresh.sent[0]?.ttl, 60 * 60, 'capped by the default TTL');

  const nearEnd = setup([web()], NOW + 29_999);
  await nearEnd.run(call);
  assert.equal(nearEnd.sent[0]?.ttl, 1);
});

test('a call that stopped ringing is not pushed (late event or retries)', async () => {
  for (const now of [NOW + 30_000, NOW + 90_000]) {
    const { run, sent, batches } = setup([web(), device()], now);
    await run(call);
    assert.deepEqual(sent, []);
    assert.deepEqual(batches, []);
  }
});

test('a call is not pushed when the user has no subscriptions or push is off', async () => {
  const { run, sent, batches } = setup([]);
  await run(call);
  assert.deepEqual(sent, []);
  assert.deepEqual(batches, []);
});

test('Expo ttl is only added for calls: a DM keeps the service default', async () => {
  const { run, batches } = setup([device()], NOW, 2);
  const dm: PushEffect = { type: 'dm', userId: calleeId, conversationId, messageId: randomUUID() };

  await run(dm);

  assert.equal(batches.length, 1);
  assert.equal('ttl' in (batches[0]?.content ?? {}), false);
});
