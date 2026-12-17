#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copy the shared Minoarc library files this page uses into lib/:
//
//     node scripts/sync-library.mjs [library dir]     (npm run sync-library)
//
// The shared library folder (default ../library/src, beside this repository) is
// where these files are edited, in its core/ (no browser API), browser/ and
// node/ parts; lib/ holds byte-for-byte copies so the page builds on its own.
// test/library.test.mjs checks the copies when the library folder is there
// (lib/build-tools.mjs: copyLibrary, compareLibrary).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { copyLibrary, libName } from '../lib/build-tools.mjs';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const FILES = ['browser/minoarc-store.js', 'browser/minoarc-picker.js', 'browser/minoarc-files.js', 'browser/minoarc-page.js', 'browser/minoarc-theme.css', 'core/chunks.mjs', 'core/deflate.mjs', 'core/png.mjs', 'core/webmcp.mjs', 'core/base64.mjs', 'core/brand.mjs', 'core/cli.mjs', 'core/kinds.mjs', 'core/text.mjs', 'core/tools.mjs', 'core/mcp.mjs', 'node/root-files.mjs', 'node/build-tools.mjs', 'node/serve.mjs'];   // in the library's src/; lib/ keeps them flat
export { libName };
export const LIBRARY = path.resolve(ROOT, '..', 'library', 'src');

const direct = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (direct) {
  try { for (const line of copyLibrary(ROOT, path.resolve(process.argv[2] || LIBRARY), FILES)) console.log(line); }
  catch (e) { console.error('scripts/sync-library.mjs: ' + e.message); process.exit(1); }
}
