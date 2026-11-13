import type { Logger } from 'pino';

import { parseVoiceEvent } from '../events/parse.js';
import type { VoiceEvent } from '../events/schemas.js';
import type { ChannelSetup } from '../infra/rabbitmq/connection.js';
import type { PushNotifier } from '../push/notifier.js';
import { createEventConsumer } from './event-consumer.js';
import type { RetryPolicy } from './event-consumer.js';
import { createEventProcessor, projectVoiceEvent } from './event-processor.js';
import type { TransactionalDb } from './event-processor.js';

export const VOICE_QUEUE = 'discordia-notifications.voice';

// Solo call.incoming: call.accepted y call.ended los usa la app por el socket de voice.
export const VOICE_ROUTING_KEYS = ['call.incoming'] as const;

export interface VoiceConsumerOptions {
  db: TransactionalDb;
  /** Exchange de discordia-voice (RABBITMQ_VOICE_EXCHANGE). */
  exchange: string;
  logger: Logger;
  /** Push de llamada entrante después del commit; sin él, no manda. */
  push?: PushNotifier;
  /** Solo para tests: una cola propia para no competir con el servicio corriendo. */
  queue?: string;
  retry?: RetryPolicy;
}

/** Llamadas privadas entrantes, desde discordia-voice: avisa por push con la app cerrada. */
export const voiceConsumer = ({
  db,
  exchange,
  logger,
  push,
  queue = VOICE_QUEUE,
  retry,
}: VoiceConsumerOptions): ChannelSetup =>
  createEventConsumer<VoiceEvent>({
    queue,
    exchange,
    routingKeys: VOICE_ROUTING_KEYS,
    parse: parseVoiceEvent,
    process: createEventProcessor(db, projectVoiceEvent, undefined, push),
    logger,
    retry,
  });
