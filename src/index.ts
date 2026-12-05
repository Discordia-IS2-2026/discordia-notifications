import { createAdapter } from '@socket.io/redis-adapter';

import { createApp } from './app.js';
import { config } from './config/index.js';
import * as incidentStore from './platform/repository.js';
import { incidentEvents } from './platform/publisher.js';
import { messagingConsumer } from './consumers/messaging.consumer.js';
import { platformConsumer } from './consumers/platform.consumer.js';
import { serversConsumer } from './consumers/servers.consumer.js';
import { usersConsumer } from './consumers/users.consumer.js';
import { voiceConsumer } from './consumers/voice.consumer.js';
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
import { createNotificationGate } from './notification-settings/notification-gate.js';
import { createNotificationSettingsRepository } from './notification-settings/notification-settings.repository.js';
import { createExpoPushSender } from './push/expo-push-sender.js';
import { createPushNotifier } from './push/notifier.js';
import { createPushRepository } from './push/push.repository.js';
import { createWebPushSender } from './push/web-push-sender.js';
import { createReadStatesRepository } from './read-states/read-states.repository.js';
import { activeServerMembers, createServerMembershipLookup } from './realtime/memberships.js';
import { createRealtimeNotifier } from './realtime/notifier.js';
import { createRevocationCheck } from './realtime/revocation.js';
import { ADAPTER_KEY, createSocketServer } from './realtime/socket-server.js';
import { createVisibleChannelsFilter } from './read-states/visible-channels-filter.js';
import { createChannelVisibility, unavailableVisibility } from './visibility/channel-visibility.js';

const logger = loggerFor('bootstrap');

const SHUTDOWN_TIMEOUT_MS = 10_000;

const main = async (): Promise<void> => {
  // Redis es obligatorio para arrancar (redis-adapter de Socket.IO). RabbitMQ
  // reconecta solo en segundo plano; PostgreSQL conecta en la primera query.
  await initRedisClients();

  // Socket.IO se crea antes que todo lo que emite y se adjunta al http.Server
  // al final. Con el redis-adapter, emits y socketsJoin/Leave alcanzan a los
  // sockets de todas las instancias.
  const io = createSocketServer({
    jwtSecret: config.jwtSecret,
    isTokenRevoked: createRevocationCheck(getRedisPubClient(), loggerFor('revocation')),
    listServerIds: createServerMembershipLookup(prisma),
    logger: loggerFor('ws'),
    adapter: createAdapter(getRedisPubClient(), getRedisSubClient(), { key: ADAPTER_KEY }),
  });
  const realtime = createRealtimeNotifier(io, loggerFor('realtime'));

  // Web Push opcional: sin VAPID no se manda a los navegadores, pero la API de
  // suscripciones y preferencias sigue andando y los dispositivos mobile (Expo
  // Push, que no necesita configuración) siguen recibiendo. /readyz no depende de esto.
  const pushRepository = createPushRepository(prisma);
  const { vapid, expoAccessToken } = config.push;
  if (!vapid) {
    logger.warn(
      { missing: config.push.missing },
      'web push disabled: VAPID not configured (mobile push still enabled)',
    );
  }
  const expoPush = createExpoPushSender({
    logger: loggerFor('expo-push'),
    removeTarget: (id) => pushRepository.deleteTarget(id),
    accessToken: expoAccessToken,
  });
  const push = createPushNotifier({
    repository: pushRepository,
    sender: vapid ? createWebPushSender(vapid) : null,
    expo: expoPush,
    logger: loggerFor('push'),
  });

  // Notificaciones destacadas de mensajes de canal: preferencias + quién puede ver el
  // canal, según servers (ADR 0005). Sin SERVERS_SERVICE_URL no se sabe, y no se
  // notifica nada destacado (fail-closed); los no leídos y las menciones siguen igual.
  // /readyz lo reporta (servers_url: unavailable) y el gate avisa cada bloqueo.
  if (!config.servers.url) {
    logger.warn('SERVERS_SERVICE_URL not configured: channel notifications disabled (fail-closed)');
  }
  const visibility = config.servers.url
    ? createChannelVisibility({
        baseUrl: config.servers.url,
        internalToken: config.servers.internalToken,
        logger: loggerFor('channel-visibility'),
      })
    : unavailableVisibility;
  const gate = createNotificationGate({
    visibility,
    realtime,
    push,
    logger: loggerFor('notification-gate'),
    // channel.activity solo a los miembros que ven el canal (H-06).
    activeMembers: (serverId) => activeServerMembers(prisma, serverId),
  });

  // Consumidores registrados antes de start(): se aplican en cada (re)conexión.
  // El prefetch (10) lo fija RabbitMQConnection sobre el channel compartido.
  const rabbitmq = new RabbitMQConnection(config.rabbitmq.url, loggerFor('rabbitmq'));
  await rabbitmq.addSetup(
    platformConsumer({ db: prisma, realtime, logger: loggerFor('platform-consumer') }),
  );
  await rabbitmq.addSetup(
    serversConsumer({
      db: prisma,
      exchange: config.rabbitmq.serversExchange,
      logger: loggerFor('servers-consumer'),
      realtime,
      push,
    }),
  );
  await rabbitmq.addSetup(
    messagingConsumer({
      db: prisma,
      exchange: config.rabbitmq.messagingExchange,
      logger: loggerFor('messaging-consumer'),
      realtime,
      push,
      gate,
      visibility: config.servers.url ? visibility : undefined,
    }),
  );
  await rabbitmq.addSetup(
    voiceConsumer({
      db: prisma,
      exchange: config.rabbitmq.voiceExchange,
      logger: loggerFor('voice-consumer'),
      push,
    }),
  );
  await rabbitmq.addSetup(
    usersConsumer({
      db: prisma,
      exchange: config.rabbitmq.usersExchange,
      logger: loggerFor('users-consumer'),
      realtime,
    }),
  );
  await rabbitmq.start();
  incidentEvents.start();

  const readiness = createReadinessProbe(
    {
      ...dependencyChecks({
        prisma,
        rabbitmq,
        redis: getRedisPubClient(),
        serversUrl: config.servers.url,
      }),
      cassandra: incidentStore.pingIncidentStore,
    },
    loggerFor('readiness'),
  );
  const server = createApp({
    platform: {
      repository: incidentStore,
      jwtSecret: config.jwtSecret,
      isTokenRevoked: createRevocationCheck(getRedisPubClient(), loggerFor('platform-revocation')),
    },
    readiness,
    readStates: createReadStatesRepository(prisma),
    realtime,
    history: { days: config.history.days },
    push: { repository: pushRepository, vapidPublicKey: vapid?.publicKey ?? null },
    notificationSettings: createNotificationSettingsRepository(prisma),
    // Sin SERVERS_SERVICE_URL no se filtra (como antes); con servers caído, tampoco.
    visibleChannels: config.servers.url
      ? createVisibleChannelsFilter({ visibility, logger: loggerFor('read-states-visibility') })
      : undefined,
  });
  io.attach(server);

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
      await incidentEvents.close();
      await incidentStore.closeIncidentStore();
      // Los push en curso usan la base: antes de desconectar Prisma. Los receipts
      // de Expo pendientes se cancelan (best effort, en memoria).
      await gate.drain();
      await push.drain();
      expoPush.close();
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
