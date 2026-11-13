import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import type { Logger } from 'pino';
import type { Server, Socket as ServerSocket } from 'socket.io';
import { io as connectClient } from 'socket.io-client';
import type { Socket as ClientSocket } from 'socket.io-client';
import { loggerFor } from '../../src/logging/logger.js';
import { createRevocationCheck } from '../../src/realtime/revocation.js';
import type { RevocationCheck } from '../../src/realtime/revocation.js';
import type { ServerMembershipLookup } from '../../src/realtime/memberships.js';
import { PLATFORM_STATUS_ROOM, serverRoom, userRoom } from '../../src/realtime/rooms.js';
import {
  ROOMS_UNAVAILABLE,
  SOCKET_PATH,
  createSocketServer,
} from '../../src/realtime/socket-server.js';

const logger = loggerFor('test');
const secret = 'test-secret';
const userId = '6f1f6a4e-9a55-4a8e-9f55-4f5b8a3f0c11';

const accessToken = (overrides: Record<string, unknown> = {}, signingSecret = secret) =>
  jwt.sign({ sub: userId, rol: 'user', type: 'access', ...overrides }, signingSecret);

const startServer = async (
  isTokenRevoked: RevocationCheck = async () => false,
  listServerIds: ServerMembershipLookup = async () => [],
) => {
  // Como en la app real: lo que no es del path de Socket.IO lo atiende el handler HTTP.
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const io = createSocketServer({ jwtSecret: secret, isTokenRevoked, listServerIds, logger });
  io.attach(httpServer);
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  return { io, url };
};

const clients: ClientSocket[] = [];
const connect = (url: string, auth: Record<string, unknown>): ClientSocket => {
  const client = connectClient(url, {
    path: SOCKET_PATH,
    auth,
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });
  clients.push(client);
  return client;
};

const connectError = async (client: ClientSocket): Promise<string> => {
  const [error] = (await once(client, 'connect_error')) as [Error];
  return error.message;
};

const stop = async (io: Server): Promise<void> => {
  for (const client of clients.splice(0)) client.disconnect();
  await io.close();
};

test('a valid access token connects and joins the user room', async (t) => {
  const { io, url } = await startServer();
  t.after(() => stop(io));

  const serverConnection = once(io, 'connection') as Promise<[ServerSocket]>;
  const client = connect(url, { token: accessToken() });
  await once(client, 'connect');
  const [serverSocket] = await serverConnection;

  const sockets = await io.in(userRoom(userId)).fetchSockets();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]?.data.userId, userId);

  const received = once(client, 'ping.test');
  io.to(userRoom(userId)).emit('ping.test', { ok: true });
  assert.deepEqual(await received, [{ ok: true }]);

  // fetchSockets() devuelve RemoteSocket (no emite eventos): se espera sobre el socket real.
  const disconnected = once(serverSocket, 'disconnect');
  client.disconnect();
  await disconnected;
});

test('handshakes without a usable access token are rejected', async (t) => {
  const { io, url } = await startServer();
  t.after(() => stop(io));
  const expected = 'missing or invalid access token in handshake auth';

  assert.equal(await connectError(connect(url, {})), expected);
  assert.equal(await connectError(connect(url, { token: '' })), expected);
  assert.equal(await connectError(connect(url, { token: 42 })), expected);
  assert.equal(await connectError(connect(url, { token: 'not-a-jwt' })), expected);
  assert.equal(await connectError(connect(url, { token: accessToken({}, 'other') })), expected);
  assert.equal(
    await connectError(connect(url, { token: accessToken({ type: 'refresh' }) })),
    expected,
  );
  assert.equal(
    await connectError(
      connect(url, { token: accessToken({ exp: Math.floor(Date.now() / 1000) - 60 }) }),
    ),
    expected,
  );
});

test('revoked tokens and failing revocation checks are rejected', async (t) => {
  const revoked = await startServer(async () => true);
  const failing = await startServer(async () => {
    throw new Error('unexpected');
  });
  t.after(() => stop(revoked.io));
  t.after(() => stop(failing.io));

  assert.equal(
    await connectError(connect(revoked.url, { token: accessToken() })),
    'access token has been revoked',
  );
  assert.equal(
    await connectError(connect(failing.url, { token: accessToken() })),
    'revocation check failed',
  );
});

test('a connected socket joins server:{serverId} for each active membership', async (t) => {
  const serverIds = [randomUUID(), randomUUID()];
  const looked: string[] = [];
  const { io, url } = await startServer(undefined, async (id) => {
    looked.push(id);
    return serverIds;
  });
  t.after(() => stop(io));

  const client = connect(url, { token: accessToken() });
  await once(client, 'connect');

  assert.deepEqual(looked, [userId]);
  const [socket] = await io.in(userRoom(userId)).fetchSockets();
  assert.ok(socket);
  for (const serverId of serverIds) assert.ok(socket.rooms.has(serverRoom(serverId)));
  assert.ok(socket.rooms.has(PLATFORM_STATUS_ROOM));

  const received = once(client, 'ping.server');
  io.to(serverRoom(serverIds[1]!)).emit('ping.server', { ok: true });
  assert.deepEqual(await received, [{ ok: true }]);
});

test('a failing membership lookup rejects the handshake without internal details', async (t) => {
  const { io, url } = await startServer(undefined, async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
  });
  t.after(() => stop(io));

  assert.equal(await connectError(connect(url, { token: accessToken() })), ROOMS_UNAVAILABLE);
  assert.equal((await io.in(userRoom(userId)).fetchSockets()).length, 0);
});

test('the socket only answers on its own path', async (t) => {
  const { io, url } = await startServer();
  t.after(() => stop(io));

  const response = await fetch(`${url}${SOCKET_PATH}/?EIO=4&transport=polling`);
  assert.equal(response.status, 200);
  const defaultPath = await fetch(`${url}/socket.io/?EIO=4&transport=polling`);
  assert.equal(defaultPath.status, 404);
});

const spyLogger = () => {
  const warnings: unknown[] = [];
  return { warnings, logger: { warn: (c: unknown) => warnings.push(c) } as unknown as Logger };
};

test('revocation check compares the token iat with password_revoked:{userId}', async () => {
  const keys: string[] = [];
  const check = createRevocationCheck(
    {
      get: async (key) => {
        keys.push(key);
        return '1000';
      },
    },
    logger,
  );

  assert.equal(await check(userId, 999), true);
  assert.equal(await check(userId, 1000), false);
  assert.equal(await check(userId, undefined), false);
  assert.deepEqual(keys, [`password_revoked:${userId}`, `password_revoked:${userId}`]);

  const neverRevoked = createRevocationCheck({ get: async () => null }, logger);
  assert.equal(await neverRevoked(userId, 1), false);
});

test('revocation check fails open when Redis is unavailable', async () => {
  const { warnings, logger: spy } = spyLogger();
  const check = createRevocationCheck(
    {
      get: async () => {
        throw new Error('ECONNREFUSED');
      },
    },
    spy,
  );

  assert.equal(await check(userId, 1), false);
  assert.equal(warnings.length, 1);
});
