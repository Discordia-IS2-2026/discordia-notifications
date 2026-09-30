import 'dotenv/config';

export type NodeEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  nodeEnv: NodeEnv;
  logLevel: string;
  port: number;
  database: {
    url: string;
  };
  rabbitmq: {
    url: string;
    messagingExchange: string;
    serversExchange: string;
    /** Consumidor de ejemplo de message.created (solo loguea). Apagado por defecto. */
    exampleConsumerEnabled: boolean;
  };
  redis: {
    url: string;
  };
  /** Mismo secreto compartido con discordia-gateway, discordia-users y discordia-messaging. */
  jwtSecret: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const intFromEnv = (env: Env, name: string, fallback: number): number => {
  const raw = env[name];

  if (raw === undefined || raw === '') {
    return fallback;
  }

  const value = Number.parseInt(raw, 10);

  if (Number.isNaN(value)) {
    throw new Error(`Invalid value for ${name}: expected an integer, got "${raw}"`);
  }

  return value;
};

const boolFromEnv = (env: Env, name: string, fallback: boolean): boolean => {
  const raw = env[name];

  if (raw === undefined || raw === '') {
    return fallback;
  }

  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;

  throw new Error(`Invalid value for ${name}: expected true/false, got "${raw}"`);
};

// Helper function to get required environment variables, throwing an error if they are missing
const requiredEnv = (env: Env, name: string): string => {
  const value = env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
};

export const loadConfig = (env: Env): AppConfig => ({
  nodeEnv: (env.NODE_ENV ?? 'development') as NodeEnv,
  logLevel: env.LOG_LEVEL ?? 'info',
  port: intFromEnv(env, 'PORT', 4040),

  database: {
    url: requiredEnv(env, 'DATABASE_URL'),
  },
  rabbitmq: {
    url: requiredEnv(env, 'RABBITMQ_URL'),
    messagingExchange: env.RABBITMQ_MESSAGING_EXCHANGE || 'discordia.messaging',
    serversExchange: env.RABBITMQ_SERVERS_EXCHANGE || 'discordia.servers',
    exampleConsumerEnabled: boolFromEnv(env, 'EXAMPLE_CONSUMER_ENABLED', false),
  },
  redis: {
    url: requiredEnv(env, 'REDIS_URL'),
  },
  jwtSecret: requiredEnv(env, 'JWT_SECRET'),
});

export const config: AppConfig = loadConfig(process.env);
