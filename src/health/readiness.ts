import type { Logger } from 'pino';

/** Resuelve si la dependencia está alcanzable; rechaza (o no resuelve a tiempo) si no. */
export type DependencyCheck = () => Promise<unknown>;

export type DependencyStatus = 'ok' | 'unavailable';

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, DependencyStatus>;
}

export type ReadinessProbe = () => Promise<ReadinessReport>;

export const DEFAULT_CHECK_TIMEOUT_MS = 2000;

const withTimeout = async (promise: Promise<unknown>, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * GET /readyz: corre todos los checks en paralelo, cada uno con su timeout,
 * y reporta el estado de cada dependencia por nombre. El detalle del error se
 * loguea pero no se expone en la respuesta.
 */
export const createReadinessProbe = (
  checks: Readonly<Record<string, DependencyCheck>>,
  logger: Logger,
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
): ReadinessProbe => {
  return async () => {
    const results = await Promise.all(
      Object.entries(checks).map(async ([name, check]): Promise<[string, DependencyStatus]> => {
        try {
          // Promise.resolve().then(): un check que tira sincrónicamente también cuenta como caído.
          await withTimeout(Promise.resolve().then(check), timeoutMs);
          return [name, 'ok'];
        } catch (error) {
          logger.warn({ err: error, dependency: name }, 'readiness check failed');
          return [name, 'unavailable'];
        }
      }),
    );

    const checksReport = Object.fromEntries(results);
    return {
      ready: results.every(([, status]) => status === 'ok'),
      checks: checksReport,
    };
  };
};
