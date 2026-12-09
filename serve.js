#!/usr/bin/env node
/**
 * Dev server for the FIT File Editor web app (internal tool, not published).
 *
 * WHY THIS EXISTS: the app is an ES-module app (`import`/`export` in
 * app/js/*.js, and index.html uses `<script type="module">`). Browsers block
 * module loading from `file://` URLs — the page origin is "null" and module
 * fetches are cross-origin requests that must be `http`, so opening
 * app/index.html by double-click fails with e.g.
 *   Safari:  "Origin null is not allowed by Access-Control-Allow-Origin. Status code: 0"
 *   Firefox: "Cross-Origin Request Blocked: ... (Reason: CORS request not http)."
 *   Chrome:  "Access to script at 'file://...' from origin 'null' has been blocked by CORS policy"
 * Therefore: do NOT open index.html directly. Serve `app/` over HTTP instead:
 *
 *   node serve.js            → http://localhost:8080
 *   node serve.js 9000      → http://localhost:9000   (PORT env var also works)
 *
 * Then open the printed URL in any browser and load a .fit file.
 *
 * Stdlib only (node:http, node:fs, node:path, node:url). No frameworks.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(__dirname, 'app');

const requested = process.argv[2] || process.env.PORT || '8080';
const PORT = Number(requested);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`serve: bad port "${requested}" (expected an integer 1-65535)`);
  process.exit(2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';

    // Resolve inside ROOT and refuse path traversal (e.g. ../../TASKS.md).
    const filePath = normalize(join(ROOT, pathname));
    if (filePath !== ROOT && !filePath.startsWith(ROOT + '/')) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }

    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': data.length,
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`serve: port ${PORT} is already in use — try another, e.g. "node serve.js ${PORT + 1}"`);
  } else {
    console.error(`serve: ${err && err.message ? err.message : err}`);
  }
  process.exit(2);
});

server.listen(PORT, () => {
  console.log(`FIT File Editor → http://localhost:${PORT}   (serving ${ROOT})`);
});