// Crea la base de DATABASE_URL si todavía no existe, antes de `prisma migrate deploy`.
//
// La instancia de PostgreSQL es la compartida de discordia-infra, cuyo
// postgres-init/ solo corre con el volumen vacío: sobre un volumen existente la
// base de este servicio no aparece sola. Se conecta a la base de mantenimiento
// `postgres` del mismo servidor, con las mismas credenciales.
import 'dotenv/config';

import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('ensure-database: Missing required environment variable: DATABASE_URL');
  process.exit(1);
}

const target = new URL(databaseUrl);
const databaseName = decodeURIComponent(target.pathname.replace(/^\//, ''));
if (!databaseName) {
  console.error('ensure-database: DATABASE_URL does not include a database name');
  process.exit(1);
}

const maintenanceUrl = new URL(databaseUrl);
maintenanceUrl.pathname = '/postgres';
// `schema` es un parámetro de Prisma, no de libpq.
maintenanceUrl.searchParams.delete('schema');

// El compose de este repo no puede esperar (depends_on) al postgres de
// discordia-infra: se reintenta la conexión mientras el servidor arranca.
const CONNECT_ATTEMPTS = 30;
const CONNECT_RETRY_MS = 2000;

const connectWithRetry = async () => {
  for (let attempt = 1; ; attempt++) {
    const candidate = new pg.Client({ connectionString: maintenanceUrl.toString() });
    try {
      await candidate.connect();
      return candidate;
    } catch (error) {
      await candidate.end().catch(() => undefined);
      if (attempt >= CONNECT_ATTEMPTS) throw error;
      console.log(`ensure-database: PostgreSQL not reachable yet (attempt ${attempt}), retrying`);
      await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS));
    }
  }
};

let client;

try {
  client = await connectWithRetry();
  const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    databaseName,
  ]);
  if (rowCount) {
    console.log(`ensure-database: database "${databaseName}" already exists`);
  } else {
    // CREATE DATABASE no acepta parámetros: se escapa el identificador.
    await client.query(`CREATE DATABASE ${client.escapeIdentifier(databaseName)}`);
    console.log(`ensure-database: created database "${databaseName}"`);
  }
} catch (error) {
  // 42P04 = duplicate_database: otra réplica la creó entre el SELECT y el CREATE.
  if (error?.code === '42P04') {
    console.log(`ensure-database: database "${databaseName}" already exists`);
  } else {
    console.error(`ensure-database: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} finally {
  await client?.end().catch(() => undefined);
}
