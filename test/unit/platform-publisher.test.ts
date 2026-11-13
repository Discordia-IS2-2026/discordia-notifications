import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { connect } from 'amqplib';
import { IncidentEventsPublisher } from '../../src/platform/publisher.js';

test('publisher confirma antes de limpiar el pendiente y no lo pierde si el broker falla', async () => {
  const event = { id: 'incident', eventId: 'event', deleted: false };
  const completed: unknown[] = [];
  let fail = true;
  const channel = Object.assign(new EventEmitter(), {
    assertExchange: async () => {},
    assertQueue: async () => {},
    bindQueue: async () => {},
    publish: (
      _exchange: string,
      key: string,
      body: Buffer,
      options: { persistent: boolean },
      confirm: (error?: Error) => void,
    ) => {
      assert.equal(key, 'platform.status.updated');
      assert.deepEqual(JSON.parse(body.toString()), {
        eventId: event.eventId,
        type: key,
        payload: {},
      });
      assert.equal(options.persistent, true);
      confirm(fail ? new Error('offline') : undefined);
    },
  });
  const connection = Object.assign(new EventEmitter(), {
    createConfirmChannel: async () => channel,
    close: async () => {},
  });
  const connector = (async () => connection) as unknown as typeof connect;
  const publisher = new IncidentEventsPublisher(
    {
      pendingIncidentNotifications: async () => [event],
      completeIncidentNotification: async (item) => {
        completed.push(item);
      },
    },
    connector,
  );
  await assert.rejects(publisher.flush(), /offline/);
  assert.equal(completed.length, 0);
  fail = false;
  await publisher.flush();
  assert.deepEqual(completed, [event]);
  await publisher.close();
});
