#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Build Voices as one self-contained page that opens straight from disk
// (where browsers load no module files and no worklet modules) or from any
// static host:
//
//     node scripts/build.mjs [player.wasm] [out dir]        (npm run build)
//
// dist/index.html is page/index.html with the audio worklet, the engine
// (engine/player.wasm, a prebuilt binary: engine/NOTICE.md), the song
// library and the General MIDI instrument bank inlined; the bank's licence
// is copied beside it. The song library is src/, ES modules: bundle()
// (lib/build-tools.mjs) joins
// them, in the order index.js imports them, into one script that sets
// globalThis.RSNG. The modules keep to a form this can join without a
// bundler: one-line `import { ... } from './x.js'` (or '../lib/x.mjs'; a lib
// file may import a lib file beside it, './y.mjs', when index.js imports that
// one too), and `export` only in front of top-level declarations (names
// unique across them).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MINOARC_FAVICON, MINOARC_LOGO_SVG } from '../lib/brand.mjs';
import { bundle as joinModules, fillPage } from '../lib/build-tools.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));   // scripts/ is one below the root
const SRC = path.join(ROOT, 'src');
const BANK_DIR = path.join(ROOT, 'banks', 'dmxopl3'), BANK = path.join(BANK_DIR, 'DMXOPL3-by-sneakernets-GS.wopl');

// src/ (and lib/*.mjs) as one classic script (lib/build-tools.mjs).
export const bundle = () => joinModules(ROOT, 'RSNG');
const page = (file, fills) => fillPage(ROOT, file, fills);

function main() {
  const wasm = process.argv[2] || path.join(ROOT, 'engine', 'player.wasm');
  const out = process.argv[3] || path.join(ROOT, 'dist');
  if (!fs.existsSync(wasm)) throw new Error(`${wasm} is missing`);
  const html = page('page/index.html', [
    ['<!--MINOARC_FAVICON-->', MINOARC_FAVICON, 'html'], ['<!--MINOARC_LOGO-->', MINOARC_LOGO_SVG, 'html'],
    ['/*WORKLET_SRC*/""', JSON.stringify(fs.readFileSync(path.join(ROOT, 'page', 'player-worklet.js'), 'utf8'))],
    ['/*WASM_B64*/""', JSON.stringify(fs.readFileSync(wasm).toString('base64'))],
    ['/*RSNG_JS*/', bundle()],
    ['/*MINOARC_STORE*/', fs.readFileSync(path.join(ROOT, 'lib', 'minoarc-store.js'), 'utf8')],
    ['/*MINOARC_PICKER*/', fs.readFileSync(path.join(ROOT, 'lib', 'minoarc-picker.js'), 'utf8')],
    ['/*MINOARC_FILES*/', fs.readFileSync(path.join(ROOT, 'lib', 'minoarc-files.js'), 'utf8')],
    ['/*MINOARC_PAGE*/', fs.readFileSync(path.join(ROOT, 'lib', 'minoarc-page.js'), 'utf8')],
    ['/*MINOARC_THEME*/', fs.readFileSync(path.join(ROOT, 'lib', 'minoarc-theme.css'), 'utf8')],
    ['/*BANK_B64*/""', JSON.stringify(fs.readFileSync(BANK).toString('base64'))]]);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'index.html'), html);
  fs.copyFileSync(path.join(BANK_DIR, 'LICENSE'), path.join(out, 'DMXOPL3-LICENSE.txt'));
  console.log(`${path.join(out, 'index.html')}: ${Buffer.byteLength(html)} bytes`);
}

const direct = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (direct) {
  try { main(); } catch (e) { console.error('scripts/build.mjs: ' + e.message); process.exit(1); }
}
