// SPDX-License-Identifier: GPL-3.0-only
// Serve a built page over http on this computer only, to try it as a web server delivers it.
//
//     node serve.mjs [dir] [port]        (dir: dist; port: 8000)
//
// Node only. Some of what the pages do needs http rather than a file opened
// from disk: an AudioWorklet, the File System Access API. Only 127.0.0.1
// listens, only files inside dir are served, and nothing is written.

import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

export const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.rsng': 'application/octet-stream', '.rgfx': 'application/octet-stream', '.rprj': 'application/zip' };

// Starts serving dir at http://127.0.0.1:port/ and gives back the server.
export function serveDir(dir, port = 8000, { host = '127.0.0.1', log = console.log } = {}) {
  const root = path.resolve(dir);
  const server = http.createServer((req, res) => {
    let url;
    try { url = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); res.end('bad address'); return; }
    const file = path.join(root, url.endsWith('/') ? url + 'index.html' : url);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(port, host, () => log(`serving ${root} at http://${host}:${server.address().port}/`));
  return server;
}

const direct = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (direct) serveDir(process.argv[2] || 'dist', +(process.argv[3] || 8000));
