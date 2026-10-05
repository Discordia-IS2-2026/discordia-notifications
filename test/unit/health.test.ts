import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Logger } from 'pino';
import { createApp } from '../../src/app.js';
import { createReadinessProbe } from '../../src/health/readiness.js';
import { sendJson } from '../../src/http/json.js';
import { withHttpHandling } from '../../src/http/request-handler.js';
import { loggerFor } from '../../src/logging/logger.js';
import { assertProblemDetails } from '../helpers/problem-details.js';
import { unusedReadStates } from '../helpers/read-states.js';

const logger = loggerFor('test');

const listen = async (server: http.Server): Promise<string> => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const close = (server: http.Server): Promise<void> =>
  new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

test('GET /livez answers without consulting any dependency', async (t) => {
  let readinessCalls = 0;
  const app = createApp({
    readiness: async () => {
      readinessCalls++;
      return { ready: false, checks: { postgres: 'unavailable' } };
    },
    readStates: unusedReadStates,
  });
  const baseUrl = await listen(app);
  t.after(() => close(app));

  const response = await fetch(`${baseUrl}/livez`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.equal(readinessCalls, 0);

  await assertProblemDetails(await fetch(`${baseUrl}/livez`, { method: 'POST' }), {
    status: 405,
    instance: '/livez',
  });
});

test('GET /readyz reports 200 when every dependency is ok', async (t) => {
  const readiness = createReadinessProbe(
    { postgres: async () => undefined, rabbitmq: async () => undefined, redis: async () => 'PONG' },
    logger,
  );
  const app = createApp({ readiness, readStates: unusedReadStates });
  const baseUrl = await listen(app);
  t.after(() => close(app));

  const response = await fetch(`${baseUrl}/readyz`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    status: 'ready',
    checks: { postgres: 'ok', rabbitmq: 'ok', redis: 'ok' },
  });

  await assertProblemDetails(await fetch(`${baseUrl}/readyz`, { method: 'DELETE' }), {
    status: 405,
    instance: '/readyz',
  });
});

test('GET /readyz reports 503 and names the failing dependency', async (t) => {
  const readiness = createReadinessProbe(
    {
      postgres: async () => undefined,
      rabbitmq: async () => {
        throw new Error('amqp://user:password@host is down');
      },
      redis: async () => 'PONG',
    },
    logger,
  );
  const app = createApp({ readiness, readStates: unusedReadStates });
  const baseUrl = await listen(app);
  t.after(() => close(app));

  const response = await fetch(`${baseUrl}/readyz`);
  const body = await response.text();

  assert.equal(response.status, 503);
  assert.deepEqual(JSON.parse(body), {
    status: 'not ready',
    checks: { postgres: 'ok', rabbitmq: 'unavailable', redis: 'ok' },
  });
  assert.doesNotMatch(body, /password/);
});

test('readiness probe marks slow and synchronously failing checks as unavailable', async () => {
  const warnings: unknown[] = [];
  const spyLogger = { warn: (context: unknown) => warnings.push(context) } as unknown as Logger;
  const readiness = createReadinessProbe(
    {
      slow: () => new Promise(() => undefined),
      sync: () => {
        throw new Error('boom');
      },
      fine: async () => undefined,
    },
    spyLogger,
    20,
  );

  assert.deepEqual(await readiness(), {
    ready: false,
    checks: { slow: 'unavailable', sync: 'unavailable', fine: 'ok' },
  });
  assert.equal(warnings.length, 2);
});

test('readiness probe with no checks is ready', async () => {
  assert.deepEqual(await createReadinessProbe({}, logger)(), { ready: true, checks: {} });
});

test('unknown routes answer 404 Problem Details', async (t) => {
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: unusedReadStates,
  });
  const baseUrl = await listen(app);
  t.after(() => close(app));

  await assertProblemDetails(await fetch(`${baseUrl}/nope?x=1`), {
    status: 404,
    detail: 'route not found',
    instance: '/nope',
  });
});

test('unexpected errors become a generic 500 and are logged', async (t) => {
  const errors: unknown[] = [];
  const infos: unknown[] = [];
  const spyLogger = {
    error: (context: unknown) => errors.push(context),
    info: (context: unknown) => infos.push(context),
    debug: () => undefined,
  } as unknown as Logger;
  const server = http.createServer(
    withHttpHandling(async (req, res) => {
      if (req.url === '/late') {
        sendJson(res, 200, { partial: true });
      }
      throw new Error('private details');
    }, spyLogger),
  );
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const response = await fetch(`${baseUrl}/boom`);
  const body = await assertProblemDetails(response, { status: 500 });
  assert.equal(body.detail, 'internal server error');
  assert.equal(errors.length, 1);
  assert.equal(infos.length, 1);

  // Si la respuesta ya salió, no se puede mandar Problem Details: se corta el socket.
  const late = await fetch(`${baseUrl}/late`);
  assert.equal(late.status, 200);
  assert.equal(errors.length, 2);
});
