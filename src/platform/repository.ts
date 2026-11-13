import { Client } from 'cassandra-driver';
import type { types } from 'cassandra-driver';
import { config } from '../config/index.js';
import { randomUUID } from 'node:crypto';
import type { PlatformIncident } from './types.js';

const client = new Client({
  contactPoints: config.cassandra.contactPoints,
  localDataCenter: config.cassandra.localDatacenter,
  protocolOptions: { port: config.cassandra.port },
});
const table = 'discordia_platform.incidents';
let initialization: Promise<void> | undefined;

export function initializeIncidentStore(): Promise<void> {
  if (!initialization) {
    initialization = (async () => {
      await client.execute(
        "CREATE KEYSPACE IF NOT EXISTS discordia_platform WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
      );
      // shortcut: una partición para el bajo volumen de avisos administrativos; particionar por período si crece el historial.
      await client.execute(`CREATE TABLE IF NOT EXISTS ${table} (
        platform text, id text, title text, description text, affected_services list<text>,
        status text, created_at timestamp, resolved_at timestamp, resolved_by text,
        notification_id text, deleted boolean,
        PRIMARY KEY (platform, id))`);
      for (const [name, type] of [
        ['notification_id', 'text'],
        ['deleted', 'boolean'],
      ]) {
        const columns = () =>
          client.execute(
            'SELECT column_name FROM system_schema.columns WHERE keyspace_name = ? AND table_name = ?',
            ['discordia_platform', 'incidents'],
            { prepare: true },
          );
        if (!(await columns()).rows.some((row) => row.column_name === name)) {
          try {
            await client.execute(`ALTER TABLE ${table} ADD ${name} ${type}`);
          } catch (error) {
            if (!(await columns()).rows.some((row) => row.column_name === name)) throw error;
          }
        }
      }
    })().catch((error) => {
      initialization = undefined;
      throw error;
    });
  }
  return initialization;
}

function fromRow(row: types.Row): PlatformIncident {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    affectedServices: row.affected_services,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() ?? null,
    resolvedBy: row.resolved_by ?? null,
  };
}

async function readRows(): Promise<types.Row[]> {
  await initializeIncidentStore();
  const rows: types.Row[] = [];
  let pageState: string | undefined;
  do {
    const page = await client.execute(`SELECT * FROM ${table} WHERE platform = ?`, ['discordia'], {
      prepare: true,
      pageState,
    });
    rows.push(...page.rows);
    pageState = page.pageState;
  } while (pageState);
  return rows;
}

export async function listIncidents(): Promise<PlatformIncident[]> {
  return (await readRows())
    .filter((row) => !row.deleted)
    .map(fromRow)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface PendingIncidentNotification {
  id: string;
  eventId: string;
  deleted: boolean;
}

export async function pendingIncidentNotifications(): Promise<PendingIncidentNotification[]> {
  return (await readRows())
    .filter((row) => row.notification_id)
    .map((row) => ({ id: row.id, eventId: row.notification_id, deleted: !!row.deleted }));
}

export async function completeIncidentNotification(
  event: PendingIncidentNotification,
): Promise<void> {
  await initializeIncidentStore();
  // La condición evita borrar una notificación nueva que llegó mientras se publicaba la anterior.
  await client.execute(
    event.deleted
      ? `DELETE FROM ${table} WHERE platform = ? AND id = ? IF notification_id = ?`
      : `UPDATE ${table} SET notification_id = null WHERE platform = ? AND id = ? IF notification_id = ?`,
    ['discordia', event.id, event.eventId],
    { prepare: true },
  );
}

export async function saveIncident(incident: PlatformIncident): Promise<void> {
  await initializeIncidentStore();
  await client.execute(
    `INSERT INTO ${table} (platform, id, title, description, affected_services, status, created_at, notification_id, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, false) IF NOT EXISTS`,
    [
      'discordia',
      incident.id,
      incident.title,
      incident.description,
      incident.affectedServices,
      incident.status,
      new Date(incident.createdAt),
      randomUUID(),
    ],
    { prepare: true },
  );
}

export async function deleteIncident(id: string): Promise<boolean> {
  await initializeIncidentStore();
  const current = (
    await client.execute(
      `SELECT title, deleted FROM ${table} WHERE platform = ? AND id = ?`,
      ['discordia', id],
      { prepare: true },
    )
  ).first();
  if (!current || current.deleted) return false;
  const result = await client.execute(
    `UPDATE ${table} SET deleted = true, notification_id = ? WHERE platform = ? AND id = ? IF title = ? AND deleted = ?`,
    [randomUUID(), 'discordia', id, current.title, current.deleted ?? null],
    { prepare: true },
  );
  return result.wasApplied();
}

export async function resolveIncident(
  id: string,
  staffId: string,
): Promise<PlatformIncident | null> {
  await initializeIncidentStore();
  const result = await client.execute(
    `SELECT * FROM ${table} WHERE platform = ? AND id = ?`,
    ['discordia', id],
    { prepare: true },
  );
  const row = result.first();
  if (!row || row.resolved_at || row.deleted) return null;
  const resolvedAt = new Date();
  const updated = await client.execute(
    `UPDATE ${table} SET resolved_at = ?, resolved_by = ?, notification_id = ?
    WHERE platform = ? AND id = ? IF resolved_at = null AND title = ? AND deleted = ?`,
    [resolvedAt, staffId, randomUUID(), 'discordia', id, row.title, row.deleted ?? null],
    { prepare: true },
  );
  return updated.wasApplied()
    ? { ...fromRow(row), resolvedAt: resolvedAt.toISOString(), resolvedBy: staffId }
    : null;
}

export async function closeIncidentStore(): Promise<void> {
  await client.shutdown();
}

export async function pingIncidentStore(): Promise<void> {
  await initializeIncidentStore();
  await client.execute('SELECT release_version FROM system.local');
}
