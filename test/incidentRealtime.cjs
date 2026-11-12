// Manual: compilar notifications y gateway. Requiere Cassandra, PostgreSQL, Redis y RabbitMQ.
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { connect } = require('amqplib');
const { io: connectSocket } = require('socket.io-client');
const load = (file) => import(pathToFileURL(path.resolve(__dirname, '../dist', file)).href);

(async () => {
  const store = await load('platform/repository.js');
  const { createApp } = await load('app.js');
  const { createSocketServer, SOCKET_PATH } = await load('realtime/socket-server.js');
  const { createRealtimeNotifier } = await load('realtime/notifier.js');
  const { platformConsumer } = await load('consumers/platform.consumer.js');
  const { IncidentEventsPublisher } = await load('platform/publisher.js');
  const { prisma, disconnectPrisma } = await load('infra/database/prisma.js');
  const { loggerFor } = await load('logging/logger.js');
  const logger = loggerFor('platform-integration');
  const queue = `discordia-notifications.test-platform-${randomUUID()}`;
  const exchange = `test.discordia.platform.${randomUUID()}`;
  const secret = process.env.JWT_SECRET;
  const userId = randomUUID();
  const server = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: {},
    platform: { repository: store, jwtSecret: secret, isTokenRevoked: async () => false },
  });
  const io = createSocketServer({
    jwtSecret: secret,
    isTokenRevoked: async () => false,
    listServerIds: async () => [],
    logger,
  });
  io.attach(server);
  const publisher = new IncidentEventsPublisher(undefined, undefined, { exchange, queue });
  const connection = await connect(process.env.RABBITMQ_URL);
  const channel = await connection.createChannel();
  const eventIds = [];
  let socket, gateway, redis, incident;
  try {
    await platformConsumer({
      db: prisma,
      realtime: createRealtimeNotifier(io, logger),
      logger,
      queue,
      exchange,
    })(channel);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const backend = `http://127.0.0.1:${server.address().port}`;
    process.env.NOTIFICATIONS_SERVICE_URL = backend;
    const gatewayRequire = createRequire(
      path.resolve(__dirname, '../../discordia-gateway/package.json'),
    );
    const { app } = gatewayRequire('./dist/app.js');
    redis = gatewayRequire('./dist/middleware/rateLimiter.js').redis;
    gateway = app.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const token = (rol) => jwt.sign({ sub: userId, type: 'access', rol }, secret);
    async function call(url, method = 'GET', body, rol = 'staff') {
      return fetch(`${base}${url}`, {
        method,
        headers: { authorization: `Bearer ${token(rol)}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    }
    socket = connectSocket(backend, {
      path: SOCKET_PATH,
      transports: ['websocket'],
      auth: { token: token('user') },
      autoConnect: false,
    });
    const ready = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    socket.connect();
    await ready;
    async function deliver() {
      const pending = (await store.pendingIncidentNotifications()).find(
        (item) => item.id === incident.id,
      );
      assert.ok(pending);
      eventIds.push(pending.eventId);
      const received = once(socket, 'platform.status.updated', {
        signal: AbortSignal.timeout(5000),
      });
      await publisher.flush();
      assert.deepEqual(await received, [{}]);
    }
    const input = {
      title: `Integración ${randomUUID()}`,
      description: 'Temporal',
      affectedServices: ['test'],
      status: 'degraded',
    };
    assert.equal((await call('/platform/incidents', 'POST', input, 'user')).status, 403);
    const created = await call('/platform/incidents', 'POST', input);
    assert.equal(created.status, 201);
    incident = await created.json();
    await deliver();
    assert.ok(
      (await (await call('/platform/status', 'GET', undefined, 'user')).json()).incidents.find(
        (item) => item.id === incident.id,
      ),
    );
    const resolved = await call(`/platform/incidents/${incident.id}/resolve`, 'POST');
    assert.equal(resolved.status, 200);
    await deliver();
    const history = await (await call('/platform/incidents')).json();
    assert.ok(history.find((item) => item.id === incident.id).resolvedAt);
    assert.equal((await call(`/platform/incidents/${incident.id}`, 'DELETE')).status, 204);
    await deliver();
    assert.equal(
      (await (await call('/platform/incidents')).json()).some((item) => item.id === incident.id),
      false,
    );
    console.log('Gateway proxy → notifications → Cassandra → RabbitMQ → WebSocket: OK');
  } finally {
    socket?.disconnect();
    await publisher.close();
    if (incident) {
      await store.deleteIncident(incident.id);
      for (const event of await store.pendingIncidentNotifications())
        if (event.id === incident.id) await store.completeIncidentNotification(event);
    }
    await store.closeIncidentStore();
    await channel.deleteQueue(queue).catch(() => {});
    await channel.deleteQueue(`${queue}.dlq`).catch(() => {});
    await channel.deleteExchange(exchange).catch(() => {});
    await connection.close();
    gateway?.closeAllConnections();
    if (gateway) await new Promise((resolve) => gateway.close(resolve));
    if (redis?.isOpen) await redis.quit();
    server.closeAllConnections();
    await io.close();
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: eventIds } } });
    await disconnectPrisma();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
