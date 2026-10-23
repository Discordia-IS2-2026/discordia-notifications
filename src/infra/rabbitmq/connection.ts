import { connect } from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger } from 'pino';

/** Declara topología y/o registra consumidores sobre un channel recién abierto. */
export type ChannelSetup = (channel: Channel) => Promise<void>;

export interface RabbitMQConnectionOptions {
  connector?: typeof connect;
  /** Espera antes del primer reintento; se duplica en cada fallo hasta maxReconnectDelayMs. */
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  prefetch?: number;
}

/**
 * Conexión a RabbitMQ con reconexión automática (backoff exponencial).
 *
 * Un solo channel compartido para consumir. Cada ChannelSetup registrado se
 * vuelve a aplicar en cada reconexión, así las colas, bindings y consumidores
 * se recrean solos después de un corte del broker. start() nunca tira: si el
 * broker no está, el servicio arranca igual, /readyz reporta rabbitmq
 * unavailable y se sigue reintentando en segundo plano.
 */
export class RabbitMQConnection {
  private model?: ChannelModel;
  private channel?: Channel;
  private readonly setups: ChannelSetup[] = [];
  private stopped = true;
  private attempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly connector: typeof connect;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly prefetch: number;

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    options: RabbitMQConnectionOptions = {},
  ) {
    this.connector = options.connector ?? connect;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.prefetch = options.prefetch ?? 10;
  }

  /** Registra un setup; si ya hay conexión, lo aplica de inmediato. */
  async addSetup(setup: ChannelSetup): Promise<void> {
    this.setups.push(setup);
    if (this.channel) await setup(this.channel);
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  isConnected(): boolean {
    return this.channel !== undefined;
  }

  /** Round trip real contra el broker (abre y cierra un channel). Lo usa /readyz. */
  async ping(): Promise<void> {
    if (!this.model || !this.channel) throw new Error('RabbitMQ is not connected');
    const channel = await this.model.createChannel();
    await channel.close();
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const model = this.model;
    this.model = undefined;
    this.channel = undefined;
    try {
      await model?.close();
    } catch (error) {
      this.logger.warn({ err: error }, 'error closing RabbitMQ connection');
    }
  }

  private async connect(): Promise<void> {
    let model: ChannelModel | undefined;
    try {
      model = await this.connector(this.url);
      if (this.stopped) {
        await model.close();
        return;
      }
      const current = model;
      current.on('error', (err: unknown) =>
        this.logger.error({ err }, 'RabbitMQ connection error'),
      );
      current.on('close', () => this.handleClose(current));

      const channel = await current.createChannel();
      channel.on('error', (err: unknown) => this.logger.error({ err }, 'RabbitMQ channel error'));
      // Un channel cerrado por el broker (ej. PRECONDITION_FAILED al declarar)
      // no se reabre solo: se cierra la conexión para reconstruir todo.
      channel.on('close', () => {
        if (this.channel === channel && !this.stopped) void current.close().catch(() => undefined);
      });
      await channel.prefetch(this.prefetch);

      this.model = current;
      this.channel = channel;
      for (const setup of this.setups) await setup(channel);

      this.attempts = 0;
      this.logger.info('connected to RabbitMQ');
    } catch (error) {
      this.logger.error({ err: error }, 'failed to connect to RabbitMQ; will retry');
      if (model && this.model === model) {
        this.model = undefined;
        this.channel = undefined;
      }
      await model?.close().catch(() => undefined);
      this.scheduleReconnect();
    }
  }

  private handleClose(model: ChannelModel): void {
    if (this.model !== model) return;
    this.model = undefined;
    this.channel = undefined;
    if (this.stopped) return;
    this.logger.warn('RabbitMQ connection closed; reconnecting');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * 2 ** Math.min(this.attempts, 16),
    );
    this.attempts++;
    this.logger.info({ delayMs, attempt: this.attempts }, 'scheduling RabbitMQ reconnection');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delayMs);
  }
}
