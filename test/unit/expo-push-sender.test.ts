import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  EXPO_PUSH_RECEIPTS_URL,
  EXPO_PUSH_SEND_URL,
  createExpoPushSender,
} from '../../src/push/expo-push-sender.js';
import type { ExpoPushContent, ExpoPushSenderOptions } from '../../src/push/expo-push-sender.js';
import type { ExpoPushTarget } from '../../src/push/push.repository.js';
import { spyLogger } from '../helpers/fake-io.js';

const device = (n = 1): ExpoPushTarget => ({
  id: randomUUID(),
  kind: 'expo',
  token: `ExponentPushToken[secret-device-${n}]`,
  platform: 'android',
});

const content: ExpoPushContent = {
  title: 'Nueva mención',
  body: 'Te mencionaron en un canal',
  data: {
    type: 'mention',
    serverId: randomUUID(),
    channelId: randomUUID(),
    messageId: randomUUID(),
  },
};

type Reply = { status: number; body?: unknown } | Error;
interface Request {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * fetch falso: responde en orden con `replies` (después, 200 con un ticket ok por
 * mensaje) y registra cada request. Los receipts se programan sin timers: quedan
 * en `scheduled` hasta que el test los corre.
 */
const setup = (replies: Reply[] = [], options: Partial<ExpoPushSenderOptions> = {}) => {
  const requests: Request[] = [];
  const removed: string[] = [];
  const sleeps: number[] = [];
  const scheduled: Array<{ task: () => Promise<void>; delayMs: number; cancelled: boolean }> = [];
  const { entries, logger } = spyLogger();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url, headers: init.headers as Record<string, string>, body });
    const reply = replies.shift() ?? {
      status: 200,
      body: { data: (body as unknown[]).map((_, n) => ({ status: 'ok', id: `ticket-${n}` })) },
    };
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
  }) as typeof fetch;
  const sender = createExpoPushSender({
    logger,
    removeTarget: async (id) => {
      removed.push(id);
    },
    fetch: fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    schedule: (task, delayMs) => {
      const entry = { task, delayMs, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    ...options,
  });
  const runReceipts = async () => {
    for (const entry of scheduled.splice(0)) if (!entry.cancelled) await entry.task();
  };
  return { sender, requests, removed, sleeps, scheduled, entries, runReceipts };
};

const tickets = (...statuses: Array<'ok' | string>) => ({
  status: 200,
  body: {
    data: statuses.map((status, n) =>
      status === 'ok'
        ? { status: 'ok', id: `ticket-${n}` }
        : { status: 'error', message: 'error', details: { error: status } },
    ),
  },
});

test('sends one high-priority message per device to the Expo API, with the content and data', async () => {
  const devices = [device(1), device(2)];
  const { sender, requests } = setup();

  await sender.send(devices, content);

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, EXPO_PUSH_SEND_URL);
  assert.equal(requests[0]?.headers['content-type'], 'application/json');
  assert.equal(requests[0]?.headers.authorization, undefined);
  assert.deepEqual(
    requests[0]?.body,
    devices.map((target) => ({
      to: target.token,
      title: content.title,
      body: content.body,
      data: content.data,
      sound: 'default',
      priority: 'high',
      channelId: 'default',
    })),
  );
});

test('uses EXPO_ACCESS_TOKEN as a Bearer token when configured', async () => {
  const { sender, requests } = setup([], { accessToken: 'expo-access-token' });

  await sender.send([device()], content);

  assert.equal(requests[0]?.headers.authorization, 'Bearer expo-access-token');
});

test('splits more than 100 devices into chunks of at most 100 messages', async () => {
  const devices = Array.from({ length: 250 }, (_, n) => device(n));
  const { sender, requests } = setup();

  await sender.send(devices, content);

  assert.deepEqual(
    requests.map((request) => (request.body as unknown[]).length),
    [100, 100, 50],
  );
  assert.deepEqual(
    requests.flatMap((request) => (request.body as Array<{ to: string }>).map((m) => m.to)),
    devices.map((target) => target.token),
  );
});

test('a DeviceNotRegistered ticket removes that device; other ticket errors are only logged', async () => {
  const [gone, rateLimited, ok] = [device(1), device(2), device(3)];
  const { sender, removed, entries } = setup([
    tickets('DeviceNotRegistered', 'MessageRateExceeded', 'ok'),
  ]);

  await sender.send([gone, rateLimited, ok], content);

  assert.deepEqual(removed, [gone.id]);
  const messages = entries.map(([level, , message]) => [level, message]);
  assert.deepEqual(messages, [
    ['info', 'expo device not registered; removed'],
    ['warn', 'expo push rejected'],
    ['debug', 'expo push accepted'],
  ]);
  assert.equal(entries[1]?.[1].error, 'MessageRateExceeded');
});

test('receipts are fetched ~15 minutes later for the accepted tickets; DeviceNotRegistered removes', async () => {
  const [first, second, third] = [device(1), device(2), device(3)];
  const { sender, requests, removed, scheduled, entries, runReceipts } = setup([
    tickets('ok', 'ok', 'DeviceNotRegistered'),
    {
      status: 200,
      body: {
        data: {
          'ticket-0': { status: 'error', details: { error: 'DeviceNotRegistered' } },
          'ticket-1': { status: 'error', details: { error: 'MessageTooBig' } },
        },
      },
    },
  ]);

  await sender.send([first, second, third], content);
  assert.deepEqual(removed, [third.id]);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.delayMs, 15 * 60 * 1000);

  await runReceipts();

  assert.equal(requests[1]?.url, EXPO_PUSH_RECEIPTS_URL);
  // Solo los tickets aceptados: el ticket con error ya se resolvió al enviar.
  assert.deepEqual(requests[1]?.body, { ids: ['ticket-0', 'ticket-1'] });
  assert.deepEqual(removed, [third.id, first.id]);
  assert.equal(entries.at(-1)?.[2], 'expo push rejected');
  assert.equal(entries.at(-1)?.[1].error, 'MessageTooBig');
  assert.equal(entries.at(-1)?.[1].stage, 'receipt');
});

test('receipts are requested per send chunk, never more than 1000 ids per request', async () => {
  const devices = Array.from({ length: 1200 }, (_, n) => device(n));
  // 12 chunks de envío con 100 tickets ok cada uno, todos con id único.
  const sends = Array.from({ length: 12 }, (_, chunk) => ({
    status: 200,
    body: {
      data: Array.from({ length: 100 }, (_, n) => ({
        status: 'ok',
        id: `ticket-${chunk * 100 + n}`,
      })),
    },
  }));
  const { sender, requests, runReceipts } = setup([
    ...sends,
    ...Array.from({ length: 12 }, () => ({ status: 200, body: { data: {} } })),
  ]);

  await sender.send(devices, content);
  await runReceipts();

  const receiptRequests = requests.filter((request) => request.url === EXPO_PUSH_RECEIPTS_URL);
  // Un grupo de receipts por chunk de envío (100 ids), nunca más de 1000 por request.
  assert.equal(receiptRequests.length, 12);
  for (const request of receiptRequests) {
    assert.ok((request.body as { ids: string[] }).ids.length <= 1000);
  }
});

test('429, 5xx and network errors are retried twice (1 s and 2 s), then warned', async () => {
  for (const failure of [
    { status: 503 },
    { status: 429 },
    Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' }),
  ]) {
    const { sender, requests, sleeps, entries, scheduled } = setup([failure, failure, failure]);

    await sender.send([device()], content);

    assert.equal(requests.length, 3, String(failure));
    assert.deepEqual(sleeps, [1_000, 2_000]);
    assert.equal(entries.at(-1)?.[0], 'warn');
    assert.equal(entries.at(-1)?.[2], 'expo push failed after retries');
    assert.equal(entries.at(-1)?.[1].attempts, 3);
    assert.equal(scheduled.length, 0);
  }
});

test('a retry that succeeds stops retrying; a 4xx is not retried', async () => {
  const retried = setup([{ status: 500 }]);
  await retried.sender.send([device()], content);
  assert.equal(retried.requests.length, 2);
  assert.deepEqual(retried.sleeps, [1_000]);
  assert.equal(retried.scheduled.length, 1);

  const rejected = setup([{ status: 400, body: { errors: [{ code: 'VALIDATION_ERROR' }] } }]);
  await rejected.sender.send([device()], content);
  assert.equal(rejected.requests.length, 1);
  assert.deepEqual(rejected.sleeps, []);
  assert.equal(rejected.entries.at(-1)?.[2], 'expo push rejected');
  assert.equal(rejected.entries.at(-1)?.[1].statusCode, 400);
});

test('receipt requests are retried too, and a failure never throws', async () => {
  const { sender, requests, sleeps, removed, runReceipts } = setup([
    tickets('ok'),
    { status: 502 },
    {
      status: 200,
      body: {
        data: { 'ticket-0': { status: 'error', details: { error: 'DeviceNotRegistered' } } },
      },
    },
  ]);
  const target = device();

  await sender.send([target], content);
  await runReceipts();

  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [1_000]);
  assert.deepEqual(removed, [target.id]);
});

test('an unexpected response is warned and nothing is removed nor scheduled', async () => {
  const { sender, removed, scheduled, entries } = setup([
    { status: 200, body: { data: [{ status: 'ok', id: 'only-one' }] } },
  ]);

  await sender.send([device(1), device(2)], content);

  assert.deepEqual(removed, []);
  assert.equal(scheduled.length, 0);
  assert.equal(entries.at(-1)?.[2], 'expo push: unexpected response');
});

test('it never throws: a failing removal is logged', async () => {
  const { entries, logger } = spyLogger();
  const sender = createExpoPushSender({
    logger,
    removeTarget: async () => {
      throw new Error('database unavailable');
    },
    fetch: (async () =>
      new Response(JSON.stringify(tickets('DeviceNotRegistered').body), {
        status: 200,
      })) as typeof fetch,
    schedule: () => () => undefined,
  });

  await assert.doesNotReject(sender.send([device()], content));
  assert.equal(entries.at(-1)?.[2], 'expo device not registered; could not remove it');
});

test('close() cancels the pending receipts', async () => {
  const { sender, scheduled, requests, runReceipts } = setup();

  await sender.send([device()], content);
  assert.equal(scheduled.length, 1);
  sender.close();
  await runReceipts();

  assert.equal(requests.length, 1);
  // Después de close no se programan más.
  await sender.send([device()], content);
  assert.equal(scheduled.length, 0);
});

test('logs carry ids only: never the device token', async () => {
  const secret = device(1);
  const { sender, entries, runReceipts } = setup([
    tickets('DeviceNotRegistered', 'ok', 'MessageRateExceeded'),
    { status: 200, body: { data: { 'ticket-1': { status: 'error', details: { error: 'X' } } } } },
  ]);

  await sender.send([secret, device(2), device(3)], content);
  await runReceipts();
  await sender.send([device(4)], content);

  const logged = JSON.stringify(entries);
  assert.ok(entries.length > 0);
  assert.equal(logged.includes('ExponentPushToken'), false);
  assert.equal(logged.includes('secret-device'), false);
  assert.ok(logged.includes(secret.id));
});
