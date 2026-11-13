import { connect } from 'amqplib';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import { loggerFor } from '../logging/logger.js';
import { config } from '../config/index.js';
import { pendingIncidentNotifications, completeIncidentNotification } from './repository.js';

const EXCHANGE = 'discordia.platform';
const QUEUE = 'discordia-notifications.platform';
const EVENT = 'platform.status.updated';

/** La notificación pendiente se guarda atómicamente en la misma fila que el cambio. */
export class IncidentEventsPublisher {
  constructor(
    private readonly store = { pendingIncidentNotifications, completeIncidentNotification },
    private readonly connector = connect,
    private readonly topology = { exchange: EXCHANGE, queue: QUEUE },
  ) {}
  private connection?: ChannelModel;
  private channel?: ConfirmChannel;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private running?: Promise<void>;

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.tick();
  }

  private tick() {
    this.running = this.flush()
      .catch((error) => {
        loggerFor('platform-publisher').warn(
          { err: error },
          'No se pudieron publicar los eventos de incidentes; se reintentará',
        );
      })
      .finally(() => {
        if (!this.stopped) this.timer = setTimeout(() => this.tick(), 1000);
      });
  }

  async flush() {
    const pending = await this.store.pendingIncidentNotifications();
    if (!pending.length) return;
    const channel = await this.getChannel();
    for (const event of pending) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('RabbitMQ confirm timeout')), 10_000);
        channel.publish(
          this.topology.exchange,
          EVENT,
          Buffer.from(
            JSON.stringify({
              eventId: event.eventId,
              type: EVENT,
              payload: {},
            }),
          ),
          { persistent: true, contentType: 'application/json', messageId: event.eventId },
          (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          },
        );
      });
      await this.store.completeIncidentNotification(event);
    }
  }

  private async getChannel(): Promise<ConfirmChannel> {
    if (this.channel) return this.channel;
    const connection = await this.connector(config.rabbitmq.url, { timeout: 5000 });
    this.connection = connection;
    connection.on('error', () => {});
    connection.on('close', () => {
      if (this.connection === connection) {
        this.connection = undefined;
        this.channel = undefined;
      }
    });
    try {
      const channel = await connection.createConfirmChannel();
      channel.on('error', () => {});
      channel.on('close', () => {
        if (this.channel === channel) {
          this.channel = undefined;
          void connection.close().catch(() => {});
        }
      });
      await channel.assertExchange(this.topology.exchange, 'topic', { durable: true });
      // Declarar la cola antes del publish conserva eventos aunque notifications esté apagado.
      await channel.assertQueue(this.topology.queue, {
        durable: true,
        deadLetterExchange: 'discordia.notifications.dlx',
        deadLetterRoutingKey: this.topology.queue,
      });
      await channel.bindQueue(this.topology.queue, this.topology.exchange, EVENT);
      this.channel = channel;
      return channel;
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.connection?.close().catch(() => {});
    await this.running;
    await this.connection?.close().catch(() => {});
  }
}

export const incidentEvents = new IncidentEventsPublisher();
