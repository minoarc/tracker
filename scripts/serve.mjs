#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Serve the built page over http on this computer only, to try it as a web
// server delivers it (audio in an AudioWorklet rather than the page fallback
// used from disk; lib/serve.mjs, from minoarc/library):
//
//     node scripts/serve.mjs [dir] [port]        (npm run serve)
//
// dir defaults to dist, port to 8000: http://127.0.0.1:8000/

import path from 'path';
import { fileURLToPath } from 'url';
import { serveDir } from '../lib/serve.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));   // scripts/ is one below the root
serveDir(process.argv[2] || path.join(ROOT, 'dist'), +(process.argv[3] || 8000));
