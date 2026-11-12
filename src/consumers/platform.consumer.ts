import type { Logger } from 'pino';
import { parsePlatformEvent } from '../events/parse.js';
import { projectPlatformEvent } from '../projections/platform.js';
import type { RealtimeNotifier } from '../realtime/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import { createEventProcessor } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const platformConsumer = ({
  db,
  realtime,
  logger,
  queue = 'discordia-notifications.platform',
  exchange = 'discordia.platform',
}: {
  db: TransactionalDb;
  realtime: RealtimeNotifier;
  logger: Logger;
  queue?: string;
  exchange?: string;
}) =>
  createEventConsumer({
    queue,
    exchange,
    routingKeys: ['platform.status.updated'],
    parse: parsePlatformEvent,
    process: createEventProcessor(db, projectPlatformEvent, realtime),
    logger,
  });
