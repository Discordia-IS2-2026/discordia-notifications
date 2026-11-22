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
    voiceExchange: string;
    usersExchange: string;
  };
  redis: {
    url: string;
  };
  /** Mismo secreto compartido con discordia-gateway, discordia-users y discordia-messaging. */
  jwtSecret: string;
  cassandra: {
    contactPoints: string[];
    port: number;
    localDatacenter: string;
  };
  push: PushConfig;
  /**
   * discordia-servers, para saber quién puede ver un canal antes de notificar (ADR
   * 0005). null: sin SERVERS_SERVICE_URL no se notifica nada destacado (fail-closed).
   */
  servers: {
    url: string | null;
    /** INTERNAL_SERVICE_TOKEN: va en x-internal-token si está definido. */
    internalToken: string | null;
  };
  /** Centro de notificaciones (GET /read-states/history). */
  history: {
    /** Ventana del historial: solo menciones y DMs de los últimos N días. */
    days: number;
  };
}

/** Claves VAPID de Web Push (`npx web-push generate-vapid-keys`). */
export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  /** Contacto del servicio para el push service: `mailto:` (o `https:`). */
  subject: string;
}

export interface PushConfig {
  /** null: push web deshabilitado (falta alguna VAPID_*). No afecta /readyz ni a Expo. */
  vapid: VapidConfig | null;
  /** Variables VAPID_* que faltan, para el warn del arranque. */
  missing: string[];
  /**
   * Access token de Expo (EXPO_ACCESS_TOKEN), opcional: solo hace falta si el
   * proyecto tiene activada la "seguridad de push" en Expo. null si no está.
   */
  expoAccessToken: string | null;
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

const positiveIntFromEnv = (env: Env, name: string, fallback: number): number => {
  const value = intFromEnv(env, name, fallback);
  if (value < 1) {
    throw new Error(`Invalid value for ${name}: expected a positive integer, got "${env[name]}"`);
  }
  return value;
};

// Helper function to get required environment variables, throwing an error if they are missing
const requiredEnv = (env: Env, name: string): string => {
  const value = env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
};

const VAPID_VARIABLES = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] as const;

/**
 * Push opcional: con las tres VAPID_* se habilita; si falta alguna, queda
 * deshabilitado (el arranque lo avisa). Un subject presente pero mal formado
 * sí falla rápido: es un error de configuración, no una ausencia.
 */
const loadPushConfig = (env: Env): PushConfig => {
  const expoAccessToken = env.EXPO_ACCESS_TOKEN || null;
  const missing = VAPID_VARIABLES.filter((name) => !env[name]);
  if (missing.length > 0) return { vapid: null, missing, expoAccessToken };

  const subject = env.VAPID_SUBJECT as string;
  if (!/^(mailto:|https:\/\/)\S+$/.test(subject)) {
    throw new Error('Invalid value for VAPID_SUBJECT: expected a mailto: or https: URL');
  }
  return {
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY as string,
      privateKey: env.VAPID_PRIVATE_KEY as string,
      subject,
    },
    missing: [],
    expoAccessToken,
  };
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
    voiceExchange: env.RABBITMQ_VOICE_EXCHANGE || 'discordia.voice',
    usersExchange: env.RABBITMQ_USERS_EXCHANGE || 'discordia.users',
  },
  redis: {
    url: requiredEnv(env, 'REDIS_URL'),
  },
  jwtSecret: requiredEnv(env, 'JWT_SECRET'),
  cassandra: {
    contactPoints: (env.CASSANDRA_CONTACT_POINTS ?? '127.0.0.1')
      .split(',')
      .map((host) => host.trim()),
    port: positiveIntFromEnv(env, 'CASSANDRA_PORT', 9042),
    localDatacenter: env.CASSANDRA_LOCAL_DATACENTER ?? 'datacenter1',
  },
  push: loadPushConfig(env),
  servers: {
    url: env.SERVERS_SERVICE_URL || null,
    internalToken: env.INTERNAL_SERVICE_TOKEN || null,
  },
  history: {
    days: positiveIntFromEnv(env, 'NOTIFICATION_HISTORY_DAYS', 30),
  },
});

export const config: AppConfig = loadConfig(process.env);
