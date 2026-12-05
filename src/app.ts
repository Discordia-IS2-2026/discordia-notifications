import http from 'node:http';

import { serveDocs } from './docs/routes.js';
import type { ReadinessProbe } from './health/readiness.js';
import { sendLiveness } from './health/liveness.js';
import { MethodNotAllowedError, NotFoundError } from './http/errors.js';
import { sendJson } from './http/json.js';
import { requestPathname } from './http/problem-details.js';
import { withHttpHandling } from './http/request-handler.js';
import { loggerFor } from './logging/logger.js';
import { NotificationSettingsController } from './notification-settings/notification-settings.controller.js';
import type { NotificationSettingsRepository } from './notification-settings/notification-settings.repository.js';
import { PushController } from './push/push.controller.js';
import type { PushRepository } from './push/push.repository.js';
import { ReadStatesController } from './read-states/read-states.controller.js';
import type { HistoryOptions } from './read-states/read-states.controller.js';
import type { ReadStatesRepository } from './read-states/read-states.repository.js';
import type { RealtimeNotifier } from './realtime/notifier.js';
import { PlatformController } from './platform/controller.js';
import type { VisibleChannelsFilter } from './read-states/visible-channels-filter.js';
import type { PlatformDependencies } from './platform/controller.js';

const logger = loggerFor('http');

export interface AppDependencies {
  platform?: PlatformDependencies;
  readiness: ReadinessProbe;
  readStates: ReadStatesRepository;
  /** Emite read_state.updated después de cada ack; sin él, no emite. */
  realtime?: RealtimeNotifier;
  /** Ventana del centro de notificaciones (default: 30 días). */
  history?: HistoryOptions;
  /** API de /push. Sin él, esas rutas no existen (404). */
  push?: {
    repository: PushRepository;
    /** null si el push está deshabilitado (sin VAPID): GET /push/vapid-public-key da 404. */
    vapidPublicKey: string | null;
  };
  /** API de /notification-settings (ADR 0005). Sin él, esas rutas no existen (404). */
  notificationSettings?: NotificationSettingsRepository;
  /** Canales que ve cada usuario (H-06): /read-states y el historial sin los privados. */
  visibleChannels?: VisibleChannelsFilter;
}

/**
 * Servidor HTTP (node:http, igual que discordia-servers). Socket.IO se engancha
 * a este mismo servidor en src/realtime/socket-server.ts y atiende su propio path.
 */
export const createApp = ({
  platform,
  readiness,
  readStates,
  realtime,
  history,
  push,
  notificationSettings,
  visibleChannels,
}: AppDependencies): http.Server => {
  const platformController = platform ? new PlatformController(platform) : null;
  const readStatesController = new ReadStatesController(
    readStates,
    realtime,
    history,
    visibleChannels,
  );
  const pushController = push ? new PushController(push.repository, push.vapidPublicKey) : null;
  const settingsController = notificationSettings
    ? new NotificationSettingsController(notificationSettings, realtime)
    : null;

  return http.createServer(
    withHttpHandling(async (req, res) => {
      const pathname = requestPathname(req);

      // /docs, /openapi.json, /livez y /readyz no requieren x-user-id.
      if (await serveDocs(req, res, pathname)) return;
      if (platformController && (await platformController.handle(req, res, pathname))) return;

      if (/^\/read-states\/?$/.test(pathname)) {
        await readStatesController.list(req, res);
        return;
      }

      if (/^\/read-states\/history\/?$/.test(pathname)) {
        await readStatesController.history(req, res);
        return;
      }

      if (/^\/read-states\/ack-all\/?$/.test(pathname)) {
        await readStatesController.ackAll(req, res);
        return;
      }

      // Antes de la ruta genérica /read-states/:channelId/ack.
      if (/^\/read-states\/ownership-transfers\/?$/.test(pathname)) {
        await readStatesController.ownershipTransfers(req, res);
        return;
      }

      if (/^\/read-states\/ownership-transfers\/ack\/?$/.test(pathname)) {
        await readStatesController.ackOwnershipTransfers(req, res);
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

      if (pushController && /^\/push\/vapid-public-key\/?$/.test(pathname)) {
        await pushController.vapidKey(req, res);
        return;
      }

      if (pushController && /^\/push\/subscriptions\/?$/.test(pathname)) {
        await pushController.subscriptions(req, res);
        return;
      }

      if (pushController && /^\/push\/devices\/?$/.test(pathname)) {
        await pushController.devices(req, res);
        return;
      }

      if (pushController && /^\/push\/preferences\/?$/.test(pathname)) {
        await pushController.preferences(req, res);
        return;
      }

      if (settingsController && /^\/notification-settings\/?$/.test(pathname)) {
        await settingsController.list(req, res);
        return;
      }

      if (settingsController && /^\/notification-settings\/effective\/?$/.test(pathname)) {
        await settingsController.effective(req, res);
        return;
      }

      const serverSettingRoute = /^\/notification-settings\/servers\/([^/]+)\/?$/.exec(pathname);
      if (settingsController && serverSettingRoute) {
        await settingsController.server(req, res, serverSettingRoute[1]);
        return;
      }

      const channelSettingRoute = /^\/notification-settings\/channels\/([^/]+)\/?$/.exec(pathname);
      if (settingsController && channelSettingRoute) {
        await settingsController.channel(req, res, channelSettingRoute[1]);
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
