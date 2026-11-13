import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../../src/app.js';
import type { ReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import type { IncidentRepository, PlatformIncident } from '../../src/platform/types.js';

test('API de incidentes: contrato, permisos firmados y persistencia delegada', async (t) => {
  const incidents = new Map<string, PlatformIncident>();
  let unavailable = false;
  let revoked = false;
  const userId = randomUUID();
  const secret = 'test-secret';
  const repository: IncidentRepository = {
    listIncidents: async () => {
      if (unavailable) throw new Error('offline');
      return [...incidents.values()];
    },
    saveIncident: async (incident) => {
      incidents.set(incident.id, incident);
    },
    resolveIncident: async (id, staffId) => {
      const incident = incidents.get(id);
      if (!incident || incident.resolvedAt) return null;
      const resolved = { ...incident, resolvedAt: new Date().toISOString(), resolvedBy: staffId };
      incidents.set(id, resolved);
      return resolved;
    },
    deleteIncident: async (id) => incidents.delete(id),
  };
  const server = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: {} as ReadStatesRepository,
    platform: { repository, jwtSecret: secret, isTokenRevoked: async () => revoked },
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = (rol: string, type = 'access') => jwt.sign({ sub: userId, rol, type }, secret);
  async function call(
    path: string,
    method = 'GET',
    body?: unknown,
    rol = 'staff',
    type = 'access',
  ) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token(rol, type)}`,
        'x-user-id': userId,
        'x-user-role': 'staff',
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const input = {
    title: ' Incidente ',
    description: ' Detalle ',
    affectedServices: [' voz '],
    status: 'degraded',
  };
  assert.equal((await fetch(`${base}/platform/status`)).status, 401);
  assert.equal((await call('/platform/status', 'GET', undefined, 'staff', 'refresh')).status, 401);
  revoked = true;
  assert.equal((await call('/platform/status')).status, 401);
  revoked = false;
  assert.deepEqual(await (await call('/platform/status', 'GET', undefined, 'user')).json(), {
    status: 'operational',
    incidents: [],
  });
  assert.equal((await call('/platform/incidents', 'POST', input, 'user')).status, 403);
  assert.equal((await call('/platform/incidents', 'GET', undefined, 'user')).status, 403);
  const missingId = randomUUID();
  assert.equal(
    (await call(`/platform/incidents/${missingId}/resolve`, 'POST', undefined, 'user')).status,
    403,
  );
  assert.equal(
    (await call(`/platform/incidents/${missingId}`, 'DELETE', undefined, 'user')).status,
    403,
  );
  assert.equal(incidents.size, 0);
  assert.equal((await call('/platform/incidents', 'POST', { ...input, title: ' ' })).status, 400);
  const created = await call('/platform/incidents', 'POST', input);
  assert.equal(created.status, 201);
  const incident = (await created.json()) as PlatformIncident;
  assert.equal(incident.title, 'Incidente');
  assert.deepEqual(incident.affectedServices, ['voz']);
  const degraded = await (await call('/platform/status', 'GET', undefined, 'user')).json();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.incidents.length, 1);
  const maintenance = (await (
    await call('/platform/incidents', 'POST', { ...input, status: 'maintenance' })
  ).json()) as PlatformIncident;
  assert.equal((await (await call('/platform/status')).json()).status, 'maintenance');
  const resolved = (await (
    await call(`/platform/incidents/${incident.id}/resolve`, 'POST')
  ).json()) as PlatformIncident;
  assert.equal(resolved.resolvedBy, userId);
  assert.ok(resolved.resolvedAt);
  assert.equal((await call(`/platform/incidents/${incident.id}/resolve`, 'POST')).status, 404);
  await call(`/platform/incidents/${maintenance.id}/resolve`, 'POST');
  assert.deepEqual(await (await call('/platform/status')).json(), {
    status: 'operational',
    incidents: [],
  });
  assert.equal((await (await call('/platform/incidents')).json()).length, 2);
  assert.equal((await call(`/platform/incidents/${incident.id}`, 'DELETE')).status, 204);
  assert.equal((await call(`/platform/incidents/${incident.id}`, 'DELETE')).status, 404);
  unavailable = true;
  assert.equal((await call('/platform/status')).status, 503);
});
