import http from 'node:http';

import type { ReadinessProbe } from './health/readiness.js';
import { sendLiveness } from './health/liveness.js';
import { MethodNotAllowedError, NotFoundError } from './http/errors.js';
import { sendJson } from './http/json.js';
import { requestPathname } from './http/problem-details.js';
import { withHttpHandling } from './http/request-handler.js';
import { loggerFor } from './logging/logger.js';

const logger = loggerFor('http');

export interface AppDependencies {
  readiness: ReadinessProbe;
}

/**
 * Servidor HTTP (node:http, igual que discordia-servers). Socket.IO se engancha
 * a este mismo servidor en src/realtime/socket-server.ts y atiende su propio path.
 */
export const createApp = ({ readiness }: AppDependencies): http.Server =>
  http.createServer(
    withHttpHandling(async (req, res) => {
      const pathname = requestPathname(req);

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
