import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MethodNotAllowedError } from '../http/errors.js';
import { sendJson } from '../http/json.js';
import { openapi } from './openapi.js';

const require = createRequire(import.meta.url);
const assets = new Map([
  ['/docs/swagger-ui.css', { file: 'swagger-ui.css', type: 'text/css; charset=utf-8' }],
  [
    '/docs/swagger-ui-bundle.js',
    { file: 'swagger-ui-bundle.js', type: 'text/javascript; charset=utf-8' },
  ],
]);
const html = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Discordia Notifications — API</title><link rel="stylesheet" href="/docs/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/docs/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',deepLinking:true,validatorUrl:null});</script>
</body></html>`;

export const serveDocs = async (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> => {
  const asset = assets.get(pathname);
  if (pathname !== '/docs' && pathname !== '/docs/' && pathname !== '/openapi.json' && !asset)
    return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new MethodNotAllowedError(['GET', 'HEAD']);
  }
  if (pathname === '/openapi.json') {
    sendJson(res, 200, openapi);
  } else if (asset) {
    // Only serve explicitly allowed package assets, never paths from the request.
    const content = await readFile(require.resolve(`swagger-ui-dist/${asset.file}`));
    res.writeHead(200, { 'content-type': asset.type });
    res.end(content);
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  }
  return true;
};
