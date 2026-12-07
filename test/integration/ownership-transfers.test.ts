import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { createEventProcessor, projectServersEvent } from '../../src/consumers/event-processor.js';
import type { ServersEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createPushNotifier } from '../../src/push/notifier.js';
import { createPushRepository } from '../../src/push/push.repository.js';
import type { PushSender } from '../../src/push/web-push-sender.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { spyLogger } from '../helpers/fake-io.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). Los eventos
// pasan por el mismo procesador que usa el consumidor de servers, con el push real
// (repositorio real, sender falso) y un RealtimeNotifier que registra los efectos.
// Fechas relativas a ahora: el historial tiene ventana y ownership.transferred
// ignora lo de más de 24 h.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const base = Date.now() - 2 * HOUR;
const at = (minute: number): Date => new Date(base + minute * MINUTE);
const keys = {
  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};

interface Transfer {
  transferId: string;
  serverId: string;
  fromOwnerId: string;
  toUserId: string;
  requestedAt: Date;
}

interface HistoryBody {
  items: Array<Record<string, unknown> & { id: string; type: string }>;
  nextCursor: string | null;
}

test('ownership transfer notifications against PostgreSQL', async (t) => {
  const created = { events: [] as string[], users: [] as string[], servers: [] as string[] };
  const track = <K extends keyof typeof created>(kind: K) => {
    const id = randomUUID();
    created[kind].push(id);
    return id;
  };

  const effects: RealtimeEffect[] = [];
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    publish: (list) => effects.push(...list),
  };
  const sent: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
  const sender: PushSender = {
    send: async (target, payload) => {
      sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
    },
  };
  const pushRepository = createPushRepository(prisma);
  const push = createPushNotifier({
    repository: pushRepository,
    sender,
    logger: spyLogger().logger,
    sleep: async () => undefined,
  });
  const processServers = createEventProcessor(prisma, projectServersEvent, realtime, push);

  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    realtime,
    push: { repository: pushRepository, vapidPublicKey: 'BPublicKey' },
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      app.close((error) => (error ? reject(error) : resolve())),
    );
    const userId = { in: created.users };
    const serverId = { in: created.servers };
    await prisma.ownershipTransferNotification.deleteMany({ where: { serverId } });
    await prisma.pushSubscription.deleteMany({ where: { userId } });
    await prisma.notificationSetting.deleteMany({ where: { userId } });
    await prisma.userSetting.deleteMany({ where: { userId } });
    await prisma.serverMembership.deleteMany({ where: { serverId } });
    await prisma.serverSuspension.deleteMany({ where: { serverId } });
    await prisma.deletedServer.deleteMany({ where: { serverId } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const request = (method: string, path: string, userId: string, body?: unknown) =>
    fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const subscribe = async (userId: string) => {
    const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
    const response = await request('POST', '/push/subscriptions', userId, { endpoint, keys });
    assert.equal(response.status, 204);
    return endpoint;
  };
  const sentTo = (endpoint: string) =>
    sent.filter((call) => call.endpoint === endpoint).map((call) => call.payload);

  const newTransfer = (minute: number, serverId = track('servers')): Transfer => ({
    transferId: randomUUID(),
    serverId,
    fromOwnerId: track('users'),
    toUserId: track('users'),
    requestedAt: at(minute),
  });

  const process = async (event: Omit<ServersEvent, 'eventId'>) => {
    const eventId = randomUUID();
    created.events.push(eventId);
    effects.length = 0;
    const outcome = await processServers({ ...event, eventId } as ServersEvent);
    await push.drain();
    return outcome;
  };
  const requested = (transfer: Transfer) =>
    process({ type: 'ownership.transfer.requested', payload: transfer });
  const rejected = (transfer: Transfer, minute: number) =>
    process({
      type: 'ownership.transfer.rejected',
      payload: { ...transfer, resolvedAt: at(minute) },
    });
  const cancelled = (transfer: Transfer, minute: number, reason = 'OWNER') =>
    process({
      type: 'ownership.transfer.cancelled',
      payload: { ...transfer, resolvedAt: at(minute), reason },
    });
  const transferred = (transfer: Transfer, transferredAt: Date) =>
    process({
      type: 'ownership.transferred',
      payload: {
        transferId: transfer.transferId,
        serverId: transfer.serverId,
        previousOwnerId: transfer.fromOwnerId,
        newOwnerId: transfer.toUserId,
        transferredAt,
        requestedAt: transfer.requestedAt,
      },
    });

  const rowsOf = (transferId: string) =>
    prisma.ownershipTransferNotification.findMany({
      where: { transferId },
      orderBy: { kind: 'asc' },
      select: { userId: true, kind: true, status: true, actorId: true, readAt: true },
    });
  const unread = async (userId: string) => {
    const response = await request('GET', '/read-states/ownership-transfers', userId);
    assert.equal(response.status, 200);
    return ((await response.json()) as { unreadCount: number }).unreadCount;
  };
  const history = async (userId: string, search = '') =>
    (await (await request('GET', `/read-states/history${search}`, userId)).json()) as HistoryBody;

  await t.test(
    'a request is stored pending, notifies both sockets and pushes the recipient',
    async () => {
      const transfer = newTransfer(1);
      const { transferId, serverId, fromOwnerId, toUserId } = transfer;
      const endpoint = await subscribe(toUserId);
      const ownerEndpoint = await subscribe(fromOwnerId);
      // Sin gate: el servidor silenciado (y en nivel 'none') no frena el aviso.
      await prisma.notificationSetting.create({
        data: {
          userId: toUserId,
          scopeType: 'server',
          scopeId: serverId,
          serverId,
          level: 'none',
          muted: true,
        },
      });

      assert.equal(await requested(transfer), 'applied');

      assert.deepEqual(await rowsOf(transferId), [
        {
          userId: toUserId,
          kind: 'request',
          status: 'PENDING',
          actorId: fromOwnerId,
          readAt: null,
        },
      ]);
      assert.deepEqual(effects, [
        {
          type: 'ownership_transfer.updated',
          transferId,
          serverId,
          status: 'PENDING',
          reason: null,
          notices: [
            { userId: toUserId, unreadCount: 1 },
            { userId: fromOwnerId, unreadCount: 0 },
          ],
        },
      ]);
      assert.deepEqual(sentTo(endpoint), [
        {
          type: 'ownership_transfer',
          kind: 'request',
          title: 'Transferencia de propiedad',
          body: 'Te pidieron que aceptes la propiedad de un servidor',
          tag: 'ownership:requests',
          url: `/servers/${serverId}?ownershipTransfers=open`,
          serverId,
          transferId,
          pendingCount: 1,
        },
      ]);
      assert.deepEqual(sentTo(ownerEndpoint), []);
      assert.equal(await unread(toUserId), 1);

      // Otro requested (reentrega con otro eventId): no cambia nada ni avisa de nuevo.
      assert.equal(await requested(transfer), 'ignored');
      assert.equal(sentTo(endpoint).length, 1);
      assert.deepEqual(effects, []);
    },
  );

  await t.test('push_enabled off: stored and emitted, but no push', async () => {
    const transfer = newTransfer(2);
    const endpoint = await subscribe(transfer.toUserId);
    assert.equal(
      (await request('PUT', '/push/preferences', transfer.toUserId, { enabled: false })).status,
      200,
    );

    assert.equal(await requested(transfer), 'applied');

    assert.equal(effects.length, 1);
    assert.deepEqual(sentTo(endpoint), []);
  });

  await t.test('the push counts only incoming pending requests of live servers', async () => {
    const first = newTransfer(3);
    const recipient = first.toUserId;
    const endpoint = await subscribe(recipient);
    const second = { ...newTransfer(4), toUserId: recipient };
    const suspended = { ...newTransfer(5), toUserId: recipient };
    // Una saliente del mismo usuario (él es el dueño): no cuenta.
    const outgoing = { ...newTransfer(6), fromOwnerId: recipient };
    await prisma.serverSuspension.create({
      data: { serverId: suspended.serverId, suspended: true, occurredAt: at(0) },
    });

    await requested(first);
    await requested(outgoing);
    // En un servidor suspendido se guarda, pero no cuenta ni se avisa.
    await requested(suspended);
    assert.deepEqual(
      sentTo(endpoint).map((payload) => payload.pendingCount),
      [1],
    );
    await requested(second);

    assert.deepEqual(
      sentTo(endpoint).map((payload) => [payload.pendingCount, payload.body]),
      [
        [1, 'Te pidieron que aceptes la propiedad de un servidor'],
        [2, 'Tenés 2 solicitudes de transferencia pendientes'],
      ],
    );
    assert.equal(await unread(recipient), 2);
  });

  await t.test('rejected: the request is resolved and the owner gets the result', async () => {
    const transfer = newTransfer(7);
    const { transferId, serverId, fromOwnerId, toUserId } = transfer;
    const ownerEndpoint = await subscribe(fromOwnerId);
    await requested(transfer);

    assert.equal(await rejected(transfer, 8), 'applied');

    assert.deepEqual(await rowsOf(transferId), [
      {
        userId: fromOwnerId,
        kind: 'rejected',
        status: 'REJECTED',
        actorId: toUserId,
        readAt: null,
      },
      { userId: toUserId, kind: 'request', status: 'REJECTED', actorId: fromOwnerId, readAt: null },
    ]);
    assert.deepEqual(effects, [
      {
        type: 'ownership_transfer.updated',
        transferId,
        serverId,
        status: 'REJECTED',
        reason: null,
        notices: [
          { userId: toUserId, unreadCount: 0 },
          { userId: fromOwnerId, unreadCount: 1 },
        ],
      },
    ]);
    assert.deepEqual(sentTo(ownerEndpoint), [
      {
        type: 'ownership_transfer',
        kind: 'rejected',
        title: 'Transferencia rechazada',
        body: 'Rechazaron la transferencia de propiedad de tu servidor',
        tag: `ownership:${transferId}`,
        url: `/servers/${serverId}`,
        serverId,
        transferId,
        pendingCount: null,
      },
    ]);
    // Una resolución repetida no vuelve a avisar.
    assert.equal(await rejected(transfer, 9), 'ignored');
    assert.equal(sentTo(ownerEndpoint).length, 1);
  });

  await t.test(
    'accepted (ownership.transferred) notifies the owner; older than 24 h is ignored',
    async () => {
      const transfer = newTransfer(10);
      const ownerEndpoint = await subscribe(transfer.fromOwnerId);
      await requested(transfer);

      assert.equal(await transferred(transfer, at(11)), 'applied');

      assert.deepEqual(
        (await rowsOf(transfer.transferId)).map((row) => [row.kind, row.status]),
        [
          ['accepted', 'ACCEPTED'],
          ['request', 'ACCEPTED'],
        ],
      );
      assert.deepEqual(
        sentTo(ownerEndpoint).map((payload) => [payload.kind, payload.title]),
        [['accepted', 'Transferencia aceptada']],
      );

      // Backlog de servers: más de 24 h, no hace nada (ni filas ni avisos).
      const old = newTransfer(0);
      const oldOwner = await subscribe(old.fromOwnerId);
      assert.equal(await transferred(old, new Date(Date.now() - 25 * HOUR)), 'ignored');
      assert.deepEqual(await rowsOf(old.transferId), []);
      assert.deepEqual(sentTo(oldOwner), []);
      assert.deepEqual(effects, []);
    },
  );

  await t.test('cancelled resolves without any push; both sockets get the reason', async () => {
    const transfer = newTransfer(12);
    const [recipient, owner] = [
      await subscribe(transfer.toUserId),
      await subscribe(transfer.fromOwnerId),
    ];
    await requested(transfer);

    assert.equal(await cancelled(transfer, 13, 'RECIPIENT_BANNED'), 'applied');

    assert.deepEqual(
      (await rowsOf(transfer.transferId)).map((row) => [row.kind, row.status]),
      [['request', 'CANCELLED']],
    );
    assert.deepEqual(effects, [
      {
        type: 'ownership_transfer.updated',
        transferId: transfer.transferId,
        serverId: transfer.serverId,
        status: 'CANCELLED',
        reason: 'RECIPIENT_BANNED',
        notices: [
          { userId: transfer.toUserId, unreadCount: 0 },
          { userId: transfer.fromOwnerId, unreadCount: 0 },
        ],
      },
    ]);
    assert.equal(sentTo(recipient).length, 1, 'only the original request');
    assert.deepEqual(sentTo(owner), []);
  });

  await t.test(
    'out of order: a resolution before its request wins; a late accept does not notify',
    async () => {
      const transfer = newTransfer(14);
      const recipient = await subscribe(transfer.toUserId);
      const owner = await subscribe(transfer.fromOwnerId);

      assert.equal(await cancelled(transfer, 15), 'applied');
      assert.equal(await requested(transfer), 'ignored');
      assert.equal(await transferred(transfer, at(16)), 'ignored');

      assert.deepEqual(
        (await rowsOf(transfer.transferId)).map((row) => [row.kind, row.status]),
        [['request', 'CANCELLED']],
      );
      assert.deepEqual(sentTo(recipient), []);
      assert.deepEqual(sentTo(owner), []);
    },
  );

  await t.test(
    'server.deleted cancels its pending requests and nothing is written after',
    async () => {
      const transfer = newTransfer(17);
      await requested(transfer);

      assert.equal(
        await process({
          type: 'server.deleted',
          payload: { serverId: transfer.serverId, deletedAt: at(18) },
        }),
        'applied',
      );

      assert.deepEqual(
        (await rowsOf(transfer.transferId)).map((row) => [row.kind, row.status]),
        [['request', 'CANCELLED']],
      );
      assert.deepEqual(effects, [
        { type: 'server.closed', serverId: transfer.serverId },
        {
          type: 'ownership_transfer.updated',
          transferId: transfer.transferId,
          serverId: transfer.serverId,
          status: 'CANCELLED',
          reason: 'SERVER_DELETED',
          notices: [
            { userId: transfer.toUserId, unreadCount: 0 },
            { userId: transfer.fromOwnerId, unreadCount: 0 },
          ],
        },
      ]);
      const late = { ...newTransfer(19, transfer.serverId) };
      assert.equal(await requested(late), 'ignored');
      assert.deepEqual(await rowsOf(late.transferId), []);
    },
  );

  await t.test('history: ownership items only with types; read and ack semantics', async () => {
    const owner = track('users');
    const recipient = track('users');
    const pending = { ...newTransfer(20), fromOwnerId: owner, toUserId: recipient };
    const done = { ...newTransfer(21), fromOwnerId: recipient, toUserId: owner };
    await requested(pending);
    await requested(done);
    await rejected(done, 22);

    // Sin types: el historial de siempre (sin avisos de transferencia).
    assert.deepEqual((await history(recipient)).items, []);

    const page = await history(recipient, '?types=mention,dm,ownership');
    assert.deepEqual(page.items, [
      {
        id: `ownership:${done.transferId}`,
        type: 'ownership',
        kind: 'rejected',
        createdAt: at(22).toISOString(),
        read: false,
        serverId: done.serverId,
        transferId: done.transferId,
        actorId: owner,
        status: 'REJECTED',
        resolvedAt: at(22).toISOString(),
      },
      {
        id: `ownership:${pending.transferId}`,
        type: 'ownership',
        kind: 'request',
        createdAt: at(20).toISOString(),
        read: false,
        serverId: pending.serverId,
        transferId: pending.transferId,
        actorId: owner,
        status: 'PENDING',
        resolvedAt: null,
      },
    ]);
    assert.equal(page.nextCursor, null);

    // Paginado con cursor sobre la rama de ownership.
    const first = await history(recipient, '?types=ownership&limit=1');
    assert.deepEqual(
      first.items.map((item) => item.id),
      [`ownership:${done.transferId}`],
    );
    assert.ok(first.nextCursor);
    const second = await history(recipient, `?types=ownership&limit=1&cursor=${first.nextCursor}`);
    assert.deepEqual(
      second.items.map((item) => item.id),
      [`ownership:${pending.transferId}`],
    );
    assert.equal(second.nextCursor, null);

    // La solicitud resuelta del otro lado (owner) ya cuenta como leída.
    assert.equal(await unread(owner), 0);
    assert.equal(await unread(recipient), 2);

    effects.length = 0;
    const ack = await request('POST', '/read-states/ownership-transfers/ack', recipient);
    assert.equal(ack.status, 204);
    assert.equal(await unread(recipient), 0);
    assert.deepEqual(effects, [
      { type: 'ownership_transfer.read', userId: recipient, unreadCount: 0 },
    ]);
    const read = await history(recipient, '?types=ownership');
    assert.deepEqual(
      read.items.map((item) => item.read),
      [true, true],
    );
    // La pendiente sigue pendiente: solo se marcó leída.
    assert.equal(read.items[1]?.status, 'PENDING');

    // ack-all también las cubre (las anteriores a read_all_at).
    const later = { ...newTransfer(23), toUserId: recipient };
    await requested(later);
    assert.equal(await unread(recipient), 1);
    assert.equal((await request('POST', '/read-states/ack-all', recipient)).status, 204);
    assert.equal(await unread(recipient), 0);
  });

  await t.test('the table rejects inconsistent rows (hand-written CHECKs)', async () => {
    const insert = (kind: string, status: string, resolvedAt: Date | null) =>
      prisma.$executeRaw`
        INSERT INTO ownership_transfer_notifications
          (user_id, transfer_id, server_id, kind, actor_id, status, created_at, resolved_at)
        VALUES (
          ${track('users')}::uuid, ${randomUUID()}::uuid, ${track('servers')}::uuid, ${kind},
          ${randomUUID()}::uuid, ${status}, now(), ${resolvedAt}::timestamptz
        )
      `;
    const violates = (constraint: string) => (error: unknown) => {
      assert.match(String((error as Error).message), new RegExp(constraint));
      return true;
    };
    await assert.rejects(insert('owner', 'PENDING', null), violates('kind'));
    await assert.rejects(insert('request', 'DONE', new Date()), violates('status'));
    await assert.rejects(insert('accepted', 'REJECTED', new Date()), violates('result_status'));
    await assert.rejects(insert('request', 'PENDING', new Date()), violates('resolved'));
  });
});
