import type { Logger } from 'pino';

import type { RealtimeServer } from '../../src/realtime/notifier.js';

export type IoCall =
  | ['emit', string, string, unknown]
  | ['socketsJoin', string, string]
  | ['socketsLeave', string, string];

/**
 * Socket.IO falso: registra cada emit/socketsJoin/socketsLeave con su room. Con
 * `fail`, cada operación tira (para probar que un fallo al emitir no rompe nada).
 */
export const fakeIo = (options: { fail?: boolean } = {}) => {
  const calls: IoCall[] = [];
  const guard = () => {
    if (options.fail) throw new Error('redis adapter unavailable');
  };
  const operator = (room: string) => ({
    emit: (event: string, payload: unknown) => {
      guard();
      calls.push(['emit', room, event, payload]);
      return true;
    },
    socketsJoin: (target: string) => {
      guard();
      calls.push(['socketsJoin', room, target]);
    },
    socketsLeave: (target: string) => {
      guard();
      calls.push(['socketsLeave', room, target]);
    },
  });
  const io = { to: operator, in: operator } as unknown as RealtimeServer;
  return { io, calls };
};

export const spyLogger = () => {
  const entries: Array<[string, Record<string, unknown>, string]> = [];
  const log = (level: string) => (context: Record<string, unknown>, message: string) =>
    entries.push([level, context, message]);
  const logger = {
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    debug: log('debug'),
  } as unknown as Logger;
  return { entries, logger };
};
