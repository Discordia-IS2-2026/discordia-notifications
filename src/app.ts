import http from 'node:http';

import { serveDocs } from './docs/routes.js';
import type { ReadinessProbe } from './health/readiness.js';
import { sendLiveness } from './health/liveness.js';
import { MethodNotAllowedError, NotFoundError } from './http/errors.js';
import { sendJson } from './http/json.js';
import { requestPathname } from './http/problem-details.js';
import { withHttpHandling } from './http/request-handler.js';
import { loggerFor } from './logging/logger.js';
import { ReadStatesController } from './read-states/read-states.controller.js';
import type { ReadStatesRepository } from './read-states/read-states.repository.js';
import type { RealtimeNotifier } from './realtime/notifier.js';

const logger = loggerFor('http');

export interface AppDependencies {
  readiness: ReadinessProbe;
  readStates: ReadStatesRepository;
  /** Emite read_state.updated después de cada ack; sin él, no emite. */
  realtime?: RealtimeNotifier;
}

/**
 * Servidor HTTP (node:http, igual que discordia-servers). Socket.IO se engancha
 * a este mismo servidor en src/realtime/socket-server.ts y atiende su propio path.
 */
export const createApp = ({ readiness, readStates, realtime }: AppDependencies): http.Server => {
  const readStatesController = new ReadStatesController(readStates, realtime);

  return http.createServer(
    withHttpHandling(async (req, res) => {
      const pathname = requestPathname(req);

      // /docs, /openapi.json, /livez y /readyz no requieren x-user-id.
      if (await serveDocs(req, res, pathname)) return;

      if (/^\/read-states\/?$/.test(pathname)) {
        await readStatesController.list(req, res);
        return;
      }

      if (/^\/read-states\/ack-all\/?$/.test(pathname)) {
        await readStatesController.ackAll(req, res);
        return;
      }

      const directAckRoute = /^\/read-states\/directs\/([^/]+)\/ack\/?$/.exec(pathname);
      if (directAckRoute) {
        await readStatesController.ackDirect(req, res, directAckRoute[1]);
        return;
      }

      const ackRoute = /^\/read-states\/([^/]+)\/ack\/?$/.exec(pathname);
      if (ackRoute) {
        await readStatesController.ack(req, res, ackRoute[1]);
        return;
      }

      if (pathname === '/livez') {
        if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
        sendLiveness(res);
        return;
      }

      if (pathname === '/readyz') {
        if (req.method !== 'GET') throw new MethodNotAllowedError(['GET']);
        const report = await readiness();
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, report.ready ? 200 : 503, {
          status: report.ready ? 'ready' : 'not ready',
          checks: report.checks,
        });
        return;
      }

      throw new NotFoundError('route not found');
    }, logger),
  );
};
