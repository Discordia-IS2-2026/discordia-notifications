import { createAdapter } from '@socket.io/redis-adapter';

import { createApp } from './app.js';
import { config } from './config/index.js';
import { messagingConsumer } from './consumers/messaging.consumer.js';
import { serversConsumer } from './consumers/servers.consumer.js';
import { dependencyChecks } from './health/dependency-checks.js';
import { createReadinessProbe } from './health/readiness.js';
import { disconnectPrisma, prisma } from './infra/database/prisma.js';
import { RabbitMQConnection } from './infra/rabbitmq/connection.js';
import {
  closeRedisClients,
  getRedisPubClient,
  getRedisSubClient,
  initRedisClients,
} from './infra/redis.js';
import { loggerFor } from './logging/logger.js';
import { createReadStatesRepository } from './read-states/read-states.repository.js';
import { createRevocationCheck } from './realtime/revocation.js';
import { ADAPTER_KEY, createSocketServer } from './realtime/socket-server.js';

const logger = loggerFor('bootstrap');

const SHUTDOWN_TIMEOUT_MS = 10_000;

const main = async (): Promise<void> => {
  // Redis es obligatorio para arrancar (redis-adapter de Socket.IO). RabbitMQ
  // reconecta solo en segundo plano; PostgreSQL conecta en la primera query.
  await initRedisClients();

  // Consumidores registrados antes de start(): se aplican en cada (re)conexión.
  // El prefetch (10) lo fija RabbitMQConnection sobre el channel compartido.
  const rabbitmq = new RabbitMQConnection(config.rabbitmq.url, loggerFor('rabbitmq'));
  await rabbitmq.addSetup(
    serversConsumer({
      db: prisma,
      exchange: config.rabbitmq.serversExchange,
      logger: loggerFor('servers-consumer'),
    }),
  );
  await rabbitmq.addSetup(
    messagingConsumer({
      db: prisma,
      exchange: config.rabbitmq.messagingExchange,
      logger: loggerFor('messaging-consumer'),
    }),
  );
  await rabbitmq.start();

  const readiness = createReadinessProbe(
    dependencyChecks({ prisma, rabbitmq, redis: getRedisPubClient() }),
    loggerFor('readiness'),
  );
  const server = createApp({ readiness, readStates: createReadStatesRepository(prisma) });
  const io = createSocketServer(server, {
    jwtSecret: config.jwtSecret,
    isTokenRevoked: createRevocationCheck(getRedisPubClient(), loggerFor('revocation')),
    logger: loggerFor('ws'),
    adapter: createAdapter(getRedisPubClient(), getRedisSubClient(), { key: ADAPTER_KEY }),
  });

  server.listen(config.port, () => {
    logger.info(
      { nodeEnv: config.nodeEnv, port: config.port },
      'discordia-notifications listening',
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    try {
      // io.close() desconecta los sockets y cierra también el http.Server
      // (el mismo de createApp): no se llama server.close() aparte.
      await io.close();
      // Después de cerrar los sockets: el adapter usa Redis hasta ese momento.
      await rabbitmq.close();
      await closeRedisClients();
      await disconnectPrisma();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', (signal) => void shutdown(signal));
  process.on('SIGTERM', (signal) => void shutdown(signal));
};

main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'fatal error during bootstrap');
  process.exit(1);
});
