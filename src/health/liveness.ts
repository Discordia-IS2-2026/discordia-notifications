import type { ServerResponse } from 'node:http';
import { sendJson } from '../http/json.js';

/**
 * GET /livez: solo confirma que el proceso responde. No consulta ninguna
 * dependencia (ver discordia-infra/skills/observability) ni comparte código
 * con readiness.ts.
 */
export const sendLiveness = (res: ServerResponse): void => {
  sendJson(res, 200, { status: 'ok' });
};
