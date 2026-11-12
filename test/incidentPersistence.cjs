// Requiere npm run build y Cassandra disponible. Cada operación corre en otro proceso.
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const storePath = path.resolve(__dirname, '../dist/platform/repository.js');
const incident = {
  id: randomUUID(),
  title: 'Prueba de persistencia',
  description: 'Temporal',
  affectedServices: ['test'],
  status: 'degraded',
  createdAt: new Date().toISOString(),
  resolvedAt: null,
  resolvedBy: null,
};
function run(code) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        `
    const storePromise = import(${JSON.stringify(pathToFileURL(storePath).href)});
    const incident = ${JSON.stringify(incident)};
    (async () => { const store = await storePromise; try { const result = await (async () => { ${code} })();
      console.log(JSON.stringify(result ?? null));
    } finally { await store.closeIncidentStore(); } })().catch(error => { console.error(error); process.exit(1); });
  `,
      ],
      { encoding: 'utf8', timeout: 60000 },
    ),
  );
}
try {
  run('await store.saveIncident(incident);');
  const pending = run(
    'return (await store.pendingIncidentNotifications()).find(item => item.id === incident.id);',
  );
  assert.ok(pending.eventId);
  assert.deepEqual(
    run('return (await store.listIncidents()).find(item => item.id === incident.id);'),
    incident,
  );
  const resolved = run('return store.resolveIncident(incident.id, "test-staff");');
  assert.equal(resolved.resolvedBy, 'test-staff');
  assert.ok(resolved.resolvedAt);
  run(`await store.completeIncidentNotification(${JSON.stringify(pending)});`);
  assert.notEqual(
    run(
      'return (await store.pendingIncidentNotifications()).find(item => item.id === incident.id);',
    ).eventId,
    pending.eventId,
  );
  assert.deepEqual(
    run('return (await store.listIncidents()).find(item => item.id === incident.id);'),
    resolved,
  );
  assert.equal(run('return store.resolveIncident(incident.id, "other-staff");'), null);
  assert.equal(run('return store.deleteIncident(incident.id);'), true);
  assert.equal(
    run('return (await store.listIncidents()).some(item => item.id === incident.id);'),
    false,
  );
  assert.equal(run('return store.resolveIncident(incident.id, "test-staff");'), null);
  console.log('Persistencia entre procesos, resolución y eliminación: OK');
} finally {
  run(
    'await store.deleteIncident(incident.id); for (const event of await store.pendingIncidentNotifications()) { if (event.id === incident.id) await store.completeIncidentNotification(event); }',
  );
}
