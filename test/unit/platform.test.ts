import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parsePlatformEvent } from '../../src/events/parse.js';
import { createEventProcessor } from '../../src/consumers/event-processor.js';
import type { TransactionalDb } from '../../src/consumers/event-processor.js';
import type { Tx } from '../../src/projections/projections.js';
import { projectPlatformEvent } from '../../src/projections/platform.js';
import { createRealtimeNotifier } from '../../src/realtime/notifier.js';
import { PLATFORM_STATUS_ROOM } from '../../src/realtime/rooms.js';
import { fakeIo, spyLogger } from '../helpers/fake-io.js';

test('platform event rejects invalid ids and strips incident contents', () => {
  const parse = (body: unknown) =>
    parsePlatformEvent('platform.status.updated', Buffer.from(JSON.stringify(body)));
  assert.equal(
    parse({ eventId: 'invalid', type: 'platform.status.updated', payload: {} }).ok,
    false,
  );
  const result = parse({
    eventId: randomUUID(),
    type: 'platform.status.updated',
    payload: { title: 'private' },
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.event.payload, {});
});

test('platform event broadcasts once after commit, duplicates are ignored', async () => {
  const { io, calls } = fakeIo();
  const { logger } = spyLogger();
  let claimed = false;
  const tx = {
    $executeRaw: async () => {
      if (claimed) return 0;
      claimed = true;
      return 1;
    },
  } as unknown as Tx;
  const db = {
    $transaction: async <T>(fn: (value: Tx) => Promise<T>) => {
      const result = await fn(tx);
      assert.equal(calls.length, 0);
      return result;
    },
  } as unknown as TransactionalDb;
  const process = createEventProcessor(
    db,
    projectPlatformEvent,
    createRealtimeNotifier(io, logger),
  );
  const event = { eventId: randomUUID(), type: 'platform.status.updated' as const, payload: {} };
  assert.equal(await process(event), 'applied');
  assert.deepEqual(calls, [['emit', PLATFORM_STATUS_ROOM, event.type, {}]]);
  calls.length = 0;
  assert.equal(await process(event), 'duplicate');
  assert.equal(calls.length, 0);
});
