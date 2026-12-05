import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import webpush from 'web-push';
import type { ExpoPushContent, ExpoPushSender } from '../../src/push/expo-push-sender.js';
import { buildExpoPushData, buildPushPayload } from '../../src/push/payload.js';
import type { PushEffect } from '../../src/push/payload.js';
import { createPushNotifier, noopPushNotifier } from '../../src/push/notifier.js';
import type { PushNotifierOptions } from '../../src/push/notifier.js';
import type { ExpoPushTarget, PushTarget, WebPushTarget } from '../../src/push/push.repository.js';
import { createWebPushSender, pushErrorStatus } from '../../src/push/web-push-sender.js';
import type { PushSender } from '../../src/push/web-push-sender.js';
import { spyLogger } from '../helpers/fake-io.js';

const userId = randomUUID();
const serverId = randomUUID();
const channelId = randomUUID();
const conversationId = randomUUID();
const messageId = randomUUID();

const mention: PushEffect = { type: 'mention', userId, serverId, channelId, messageId };
const dm: PushEffect = { type: 'dm', userId, conversationId, messageId };

const target = (n = 1): WebPushTarget => ({
  id: randomUUID(),
  kind: 'web',
  endpoint: `https://push.example.com/send/secret-token-${n}`,
  p256dh: `p256dh-key-${n}`,
  auth: `auth-key-${n}`,
});

/** Error como el WebPushError de web-push: con statusCode. */
const httpError = (statusCode: number) =>
  Object.assign(new Error('Received unexpected response code'), { statusCode });

interface Setup {
  targets?: PushTarget[];
  count?: number;
  /** Respuesta de cada intento, en orden: un número es un error con ese status. */
  responses?: Array<number | Error | 'ok'>;
  options?: Partial<PushNotifierOptions>;
}

const setup = ({ targets = [target()], count = 1, responses = [], options = {} }: Setup = {}) => {
  const sent: Array<{ target: PushTarget; payload: unknown; ttl: number; timeoutMs: number }> = [];
  const deleted: string[] = [];
  const counted: Array<[string, string, string]> = [];
  const sleeps: number[] = [];
  const sender: PushSender = {
    send: async (to, payload, { ttl, timeoutMs }) => {
      sent.push({ target: to, payload: JSON.parse(payload), ttl, timeoutMs });
      const response = responses.shift() ?? 'ok';
      if (response === 'ok') return;
      throw typeof response === 'number' ? httpError(response) : response;
    },
  };
  const { entries, logger } = spyLogger();
  const notifier = createPushNotifier({
    repository: {
      listTargets: async () => targets,
      deleteTarget: async (id) => {
        deleted.push(id);
      },
      unreadMentions: async (user, channel) => {
        counted.push(['mentions', user, channel]);
        return count;
      },
      unreadDirectMessages: async (user, conversation) => {
        counted.push(['directs', user, conversation]);
        return count;
      },
      channelUnread: async (user, channel) => {
        counted.push(['channel', user, channel]);
        return count > 0;
      },
      ownershipTransferCount: async (user, transfer, kind) => {
        counted.push([`ownership:${kind}`, user, transfer]);
        return count;
      },
    },
    sender,
    logger,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  const run = async (...effects: PushEffect[]) => {
    notifier.publish(effects);
    await notifier.drain();
  };
  return { run, notifier, sent, deleted, counted, sleeps, entries };
};

test('a mention is sent to every subscription with the current count, a short TTL and a timeout', async () => {
  const targets = [target(1), target(2)];
  const { run, sent, counted } = setup({ targets, count: 3 });

  await run(mention);

  assert.deepEqual(counted, [['mentions', userId, channelId]]);
  assert.deepEqual(
    sent.map((call) => call.target.id),
    targets.map((t) => t.id),
  );
  for (const call of sent) {
    assert.equal(call.ttl, 3600);
    assert.equal(call.timeoutMs, 10_000);
    assert.deepEqual(call.payload, buildPushPayload(mention, 3));
  }
});

test('a DM uses the unread count of its conversation', async () => {
  const { run, sent, counted } = setup({ count: 2 });

  await run(dm);

  assert.deepEqual(counted, [['directs', userId, conversationId]]);
  assert.deepEqual(sent[0]?.payload, buildPushPayload(dm, 2));
});

test('without subscriptions (or with push disabled) nothing is counted nor sent', async () => {
  // listTargets ya excluye a quien tiene push_enabled = false (ver integración).
  const { run, sent, counted, entries } = setup({ targets: [] });

  await run(mention, dm);

  assert.deepEqual(sent, []);
  assert.deepEqual(counted, []);
  assert.deepEqual(
    entries.map(([level, , message]) => [level, message]),
    [
      ['debug', 'push skipped: no targets'],
      ['debug', 'push skipped: no targets'],
    ],
  );
});

test('nothing is sent if the user already read it before the push went out', async () => {
  const { run, sent } = setup({ count: 0 });

  await run(mention, dm);

  assert.deepEqual(sent, []);
});

for (const status of [404, 410]) {
  test(`a ${status} removes the subscription without retrying`, async () => {
    const gone = target();
    const { run, sent, deleted, sleeps, entries } = setup({
      targets: [gone],
      responses: [status],
    });

    await run(dm);

    assert.equal(sent.length, 1);
    assert.deepEqual(deleted, [gone.id]);
    assert.deepEqual(sleeps, []);
    assert.equal(entries.at(-1)?.[2], 'push subscription expired; removed');
  });
}

for (const status of [400, 413, 403]) {
  test(`a ${status} is logged as rejected, without retrying nor deleting`, async () => {
    const { run, sent, deleted, entries } = setup({ responses: [status] });

    await run(dm);

    assert.equal(sent.length, 1);
    assert.deepEqual(deleted, []);
    assert.deepEqual(entries.at(-1)?.slice(0, 1), ['warn']);
    assert.equal(entries.at(-1)?.[1].statusCode, status);
    assert.equal(entries.at(-1)?.[2], 'push rejected');
  });
}

test('5xx, 429 and network errors are retried twice with exponential backoff, then warned', async () => {
  for (const failure of [503, 429, Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })]) {
    const { run, sent, sleeps, entries } = setup({ responses: [failure, failure, failure] });

    await run(dm);

    assert.equal(sent.length, 3, String(failure));
    assert.deepEqual(sleeps, [1_000, 2_000]);
    const [level, context, message] = entries.at(-1) ?? [];
    assert.equal(level, 'warn');
    assert.equal(message, 'push failed after retries');
    assert.equal(context?.attempts, 3);
  }
});

test('a retry that succeeds stops retrying', async () => {
  const { run, sent, sleeps, entries } = setup({ responses: [500, 'ok'] });

  await run(dm);

  assert.equal(sent.length, 2);
  assert.deepEqual(sleeps, [1_000]);
  assert.deepEqual(entries.at(-1)?.slice(0, 1), ['debug']);
  assert.equal(entries.at(-1)?.[1].attempts, 2);
});

test('it never throws: repository and sender failures only reach the logs', async () => {
  const { entries, logger } = spyLogger();
  const notifier = createPushNotifier({
    repository: {
      listTargets: async () => {
        throw new Error('database unavailable');
      },
      deleteTarget: async () => undefined,
      unreadMentions: async () => 1,
      unreadDirectMessages: async () => 1,
    },
    sender: {
      send: () => {
        throw new Error('sync failure');
      },
    },
    logger,
  });

  assert.doesNotThrow(() => notifier.publish([dm]));
  await notifier.drain();
  assert.deepEqual(
    entries.map(([level, , message]) => [level, message]),
    [['warn', 'push delivery failed']],
  );

  // Un fallo al borrar una suscripción vencida tampoco tira.
  const { logger: deleteLogger, entries: deleteEntries } = spyLogger();
  const withFailingDelete = createPushNotifier({
    repository: {
      listTargets: async () => [target()],
      deleteTarget: async () => {
        throw new Error('database unavailable');
      },
      unreadMentions: async () => 1,
      unreadDirectMessages: async () => 1,
    },
    sender: { send: async () => Promise.reject(httpError(410)) },
    logger: deleteLogger,
  });
  withFailingDelete.publish([dm]);
  await withFailingDelete.drain();
  assert.equal(deleteEntries.at(-1)?.[2], 'push subscription expired; could not remove it');
});

test('logs carry ids only: never the endpoint nor the keys', async () => {
  const secret = target();
  // Un vencido (info), uno que agota los reintentos (warn) y uno rechazado (warn).
  const { run, entries } = setup({
    targets: [secret, target(2), target(3)],
    responses: [410, 503, 400, 503, 503],
  });

  await run(dm);

  const logged = JSON.stringify(entries);
  assert.ok(entries.length > 0);
  for (const value of [secret.endpoint, secret.p256dh, secret.auth, 'secret-token']) {
    assert.equal(logged.includes(value), false, value);
  }
  assert.ok(logged.includes(secret.id));
});

test('concurrent sends are bounded across users', async () => {
  let active = 0;
  let peak = 0;
  const targets = Array.from({ length: 6 }, (_, n) => target(n));
  const notifier = createPushNotifier({
    repository: {
      listTargets: async () => targets,
      deleteTarget: async () => undefined,
      unreadMentions: async () => 1,
      unreadDirectMessages: async () => 1,
    },
    sender: {
      send: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
      },
    },
    logger: spyLogger().logger,
    concurrency: 2,
  });

  notifier.publish([dm, mention]);
  await notifier.drain();

  assert.equal(peak, 2);
});

const device = (n = 1): ExpoPushTarget => ({
  id: randomUUID(),
  kind: 'expo',
  token: `ExponentPushToken[device-${n}]`,
  platform: 'android',
});

/** Sender de Expo falso: registra cada batch (un llamado por efecto). */
const fakeExpo = () => {
  const batches: Array<{ targets: readonly ExpoPushTarget[]; content: ExpoPushContent }> = [];
  const expo: ExpoPushSender = {
    send: async (targets, content) => {
      batches.push({ targets, content });
    },
    close: () => undefined,
  };
  return { expo, batches };
};

test('mixed targets: browsers go through web-push one by one, devices in one Expo batch', async () => {
  const browsers = [target(1), target(2)];
  const devices = [device(1), device(2)];
  const { expo, batches } = fakeExpo();
  const { run, sent, counted } = setup({
    targets: [browsers[0]!, devices[0]!, browsers[1]!, devices[1]!],
    count: 2,
    options: { expo },
  });

  await run(mention);

  assert.deepEqual(counted, [['mentions', userId, channelId]]);
  assert.deepEqual(
    sent.map((call) => call.target.id),
    browsers.map((b) => b.id),
  );
  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0]?.targets.map((d) => d.id),
    devices.map((d) => d.id),
  );
  const web = buildPushPayload(mention, 2);
  assert.deepEqual(batches[0]?.content, {
    title: web.title,
    body: web.body,
    data: { type: 'mention', serverId, channelId, messageId },
  });
});

test('the Expo data carries only ids (no web url) for mentions and DMs', () => {
  assert.deepEqual(buildExpoPushData(mention), { type: 'mention', serverId, channelId, messageId });
  assert.deepEqual(buildExpoPushData(dm), { type: 'dm', conversationId, messageId });
  assert.equal('url' in buildExpoPushData(dm), false);
});

test('without VAPID (no web sender) devices still get the push and browsers are skipped', async () => {
  const { expo, batches } = fakeExpo();
  const { run, entries } = setup({
    targets: [target(1), device(1)],
    options: { sender: null, expo },
  });

  await run(dm);

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0]?.content.data, { type: 'dm', conversationId, messageId });
  assert.ok(entries.some(([, , message]) => message === 'web push skipped: VAPID not configured'));
});

test('devices are skipped (not failed) when there is no Expo sender, and still respect the count', async () => {
  const { run, sent, entries } = setup({ targets: [device(1)] });
  await run(dm);
  assert.deepEqual(sent, []);
  assert.ok(entries.some(([, , message]) => message === 'expo push skipped: not configured'));

  const { expo, batches } = fakeExpo();
  const read = setup({ targets: [device(1)], count: 0, options: { expo } });
  await read.run(mention);
  assert.deepEqual(batches, []);
});

test('the web concurrency limit does not hold back the Expo batch', async () => {
  let releaseWeb: () => void = () => undefined;
  const webBlocked = new Promise<void>((resolve) => (releaseWeb = resolve));
  const { expo, batches } = fakeExpo();
  const notifier = createPushNotifier({
    repository: {
      listTargets: async () => [target(1), target(2), device(1)],
      deleteTarget: async () => undefined,
      unreadMentions: async () => 1,
      unreadDirectMessages: async () => 1,
    },
    sender: { send: () => webBlocked },
    expo,
    logger: spyLogger().logger,
    concurrency: 1,
  });

  notifier.publish([dm]);
  // Los web quedan trabados (concurrencia 1, el primero sin resolver); el batch sale igual.
  for (let i = 0; i < 20 && batches.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(batches.length, 1);

  releaseWeb();
  await notifier.drain();
});

test('a message push (level all) is sent only while the channel is still unread', async () => {
  const message: PushEffect = { type: 'message', userId, serverId, channelId, messageId };
  const { run, sent, counted } = setup({ count: 1 });

  await run(message);

  assert.deepEqual(counted, [['channel', userId, channelId]]);
  assert.deepEqual(sent[0]?.payload, {
    type: 'message',
    title: 'Mensajes nuevos',
    body: 'Hay mensajes nuevos en un canal',
    tag: `channel:${channelId}`,
    url: `/servers/${serverId}/channels/${channelId}`,
    serverId,
    channelId,
    messageId,
  });
  assert.deepEqual(buildExpoPushData(message), { type: 'message', serverId, channelId, messageId });

  const read = setup({ count: 0 });
  await read.run(message);
  assert.deepEqual(read.sent, []);
});

test('the noop notifier sends nothing', async () => {
  assert.doesNotThrow(() => noopPushNotifier.publish([dm]));
  await noopPushNotifier.drain();
});

test('payloads are generic, without content nor names, with a tag and the front-end route', () => {
  assert.deepEqual(buildPushPayload(mention, 1), {
    type: 'mention',
    title: 'Nueva mención',
    body: 'Te mencionaron en un canal',
    tag: `mention:${channelId}`,
    url: `/servers/${serverId}/channels/${channelId}`,
    serverId,
    channelId,
    messageId,
    mentionCount: 1,
  });
  assert.equal(buildPushPayload(mention, 4).body, 'Tenés 4 menciones sin leer en un canal');

  assert.deepEqual(buildPushPayload(dm, 1), {
    type: 'dm',
    title: 'Nuevo mensaje directo',
    body: 'Tenés 1 mensaje directo sin leer',
    tag: `dm:${conversationId}`,
    url: `/messages/${conversationId}`,
    conversationId,
    messageId,
    unreadCount: 1,
  });
  assert.equal(buildPushPayload(dm, 5).body, 'Tenés 5 mensajes directos sin leer');
});

test('pushErrorStatus reads the push service status, if any', () => {
  assert.equal(pushErrorStatus(httpError(410)), 410);
  assert.equal(pushErrorStatus(new Error('socket hang up')), undefined);
  assert.equal(pushErrorStatus({ statusCode: '500' }), undefined);
  assert.equal(pushErrorStatus(null), undefined);
});

test('the web-push sender validates the VAPID keys when created', () => {
  const keys = webpush.generateVAPIDKeys();
  const sender = createWebPushSender({
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: 'mailto:equipo@discordia.local',
  });
  assert.equal(typeof sender.send, 'function');

  assert.throws(() =>
    createWebPushSender({
      publicKey: 'not-a-key',
      privateKey: keys.privateKey,
      subject: 'mailto:equipo@discordia.local',
    }),
  );
});

// --- Transferencias de propiedad (sin NotificationGate: solo push_enabled vía listTargets) ---

const transferId = randomUUID();
const ownershipRequest: PushEffect = {
  type: 'ownership_transfer',
  kind: 'request',
  userId,
  serverId,
  transferId,
};

test('an ownership request push carries the pending count, a shared tag and no names', () => {
  assert.deepEqual(buildPushPayload(ownershipRequest, 1), {
    type: 'ownership_transfer',
    kind: 'request',
    title: 'Transferencia de propiedad',
    body: 'Te pidieron que aceptes la propiedad de un servidor',
    tag: 'ownership:requests',
    url: `/servers/${serverId}?ownershipTransfers=open`,
    serverId,
    transferId,
    pendingCount: 1,
  });
  assert.equal(
    buildPushPayload(ownershipRequest, 3).body,
    'Tenés 3 solicitudes de transferencia pendientes',
  );
});

test('the owner gets the result (accepted or rejected) with its own tag', () => {
  for (const [kind, title, body] of [
    [
      'accepted',
      'Transferencia aceptada',
      'Aceptaron la transferencia de propiedad de tu servidor',
    ],
    [
      'rejected',
      'Transferencia rechazada',
      'Rechazaron la transferencia de propiedad de tu servidor',
    ],
  ] as const) {
    assert.deepEqual(buildPushPayload({ ...ownershipRequest, kind }, 1), {
      type: 'ownership_transfer',
      kind,
      title,
      body,
      tag: `ownership:${transferId}`,
      url: `/servers/${serverId}`,
      serverId,
      transferId,
      pendingCount: null,
    });
  }
});

test('Expo data for a transfer carries only kind and ids', () => {
  assert.deepEqual(buildExpoPushData(ownershipRequest), {
    type: 'ownership_transfer',
    kind: 'request',
    serverId,
    transferId,
  });
});

test('an ownership push asks for its count and is skipped when it is 0 (resolved or read)', async () => {
  const { expo, batches } = fakeExpo();
  const pending = setup({ targets: [target(), device()], count: 2, options: { expo } });

  await pending.run(ownershipRequest);

  assert.deepEqual(pending.counted, [['ownership:request', userId, transferId]]);
  assert.deepEqual(pending.sent[0]?.payload, buildPushPayload(ownershipRequest, 2));
  assert.deepEqual(batches[0]?.content, {
    title: 'Transferencia de propiedad',
    body: 'Tenés 2 solicitudes de transferencia pendientes',
    data: { type: 'ownership_transfer', kind: 'request', serverId, transferId },
  });

  const resolved = setup({ count: 0 });
  await resolved.run({ ...ownershipRequest, kind: 'accepted' });
  assert.deepEqual(resolved.counted, [['ownership:accepted', userId, transferId]]);
  assert.deepEqual(resolved.sent, []);
});
