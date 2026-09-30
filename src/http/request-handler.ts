import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { HttpError } from './errors.js';
import { requestPathname, sendProblemDetails } from './problem-details.js';

export type AsyncRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const durationMs = (startedAt: bigint): number =>
  Number((Number(process.hrtime.bigint() - startedAt) / 1_000_000).toFixed(3));

export const withHttpHandling =
  (handler: AsyncRequestHandler, logger: Logger): RequestListener =>
  (req, res) => {
    const startedAt = process.hrtime.bigint();
    const path = requestPathname(req);
    let requestLogged = false;
    const logRequest = (): void => {
      if (requestLogged) return;
      requestLogged = true;
      const context = {
        method: req.method ?? 'UNKNOWN',
        path,
        statusCode: res.statusCode,
        durationMs: durationMs(startedAt),
      };
      // Los probes corren cada pocos segundos: a debug para no inundar los logs.
      if (path === '/livez' || path === '/readyz') logger.debug(context, 'http request completed');
      else logger.info(context, 'http request completed');
    };
    res.once('finish', logRequest);
    res.once('close', logRequest);

    void handler(req, res).catch((error: unknown) => {
      const controlledError = error instanceof HttpError ? error : null;
      if (!controlledError) {
        logger.error(
          { err: error, method: req.method ?? 'UNKNOWN', path },
          'unhandled HTTP request error',
        );
      }

      if (res.headersSent) {
        res.destroy();
        return;
      }

      sendProblemDetails(req, res, controlledError ?? new HttpError(500, 'internal server error'));
    });
  };
