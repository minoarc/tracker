// SPDX-License-Identifier: GPL-3.0-only
// The build steps the Minoarc apps share, so each page builds as one self-contained file with no bundler.
//
// Node only (fs and path). bundle() joins an app's ES modules (src/ and its
// lib/ copies) into one classic script, moduleScript() makes one shared
// module a classic script that sets a global, fillPage() fills a page's
// placeholders, and copyLibrary() / compareLibrary() keep an app's lib/
// copies of this library byte for byte the same as the library's files.

import fs from 'fs';
import path from 'path';

const IMPORT = /^import \{[^}]*\} from '(\.\/[\w-]+\.js|\.\.\/lib\/[\w-]+\.mjs)';$/;
const LIB_IMPORT = /^import \{[^}]*\} from '\.\/([\w-]+\.mjs)';$/;     // in lib/: a lib file beside it
const EXPORT = /^export (async function|function|const|let|class) /;

// The app's library (index, default src/index.js) as one classic script that sets globalThis[name]:
// the modules in the order index imports them, then index. The modules keep to a form this can
// join: one-line `import { ... } from './x.js'` (or '../lib/x.mjs'; a lib file may import a lib
// file beside it, './y.mjs', when index imports that one too), `export` only in front of top-level
// declarations (names unique across them), and `export default <name>;` at the end of index.
export function bundle(root, name, { index = 'src/index.js', tool = 'scripts/build.mjs' } = {}) {
  const dir = path.posix.dirname(index), end = `export default ${name};`;
  const order = [...fs.readFileSync(path.join(root, index), 'utf8').matchAll(new RegExp(IMPORT.source, 'gm'))]
    .map((m) => (m[1].startsWith('./') ? `${dir}/${m[1].slice(2)}` : m[1].slice(3))).concat(index);
  const parts = order.map((file) => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const joined = (l) => IMPORT.test(l) || (file.startsWith('lib/') && LIB_IMPORT.test(l));
    for (const line of text.split('\n')) {
      const sib = file.startsWith('lib/') && line.match(LIB_IMPORT);
      if (sib && !order.includes('lib/' + sib[1])) throw new Error(`${file} imports lib/${sib[1]}, which ${index} must import too`);
      if (/^\s*(import|export)\b/.test(line) && !joined(line) && !EXPORT.test(line) && line !== end)
        throw new Error(`${file}: "${line.trim()}" is not a form ${tool} can join`);
    }
    const body = text.split('\n').filter((l) => !joined(l) && l !== end).map((l) => l.replace(EXPORT, '$1 ')).join('\n');
    return `// ---- ${file}\n${body}`;
  });
  return `(function () {\n'use strict';\n${parts.join('\n')}\nglobalThis.${name} = ${name};\n})();\n`;
}

// A shared ES module with no imports (lib/*.mjs) as a classic script that sets
// globalThis[name] to an object of its exports.
export function moduleScript(root, file, name, { tool = 'scripts/build.mjs' } = {}) {
  const names = [];
  const body = fs.readFileSync(path.join(root, file), 'utf8').split('\n').map((line) => {
    if (/^\s*import\b/.test(line)) throw new Error(`${file}: imports are not joined here: "${line.trim()}"`);
    const m = /^export (async function|function|const|let|class) (\w+)/.exec(line);
    if (m) { names.push(m[2]); return line.slice('export '.length); }
    if (/^\s*export\b/.test(line)) throw new Error(`${file}: "${line.trim()}" is not a form ${tool} can join`);
    return line;
  }).join('\n');
  return `globalThis.${name} = (() => {\n'use strict';\n${body}\nreturn { ${names.join(', ')} };\n})();\n`;
}

// The page (file, under root) with its placeholders filled, each [marker, text or () => text]
// for a script or style sheet, where </ is written <\/ so nothing ends it early, or
// [marker, text, 'html'] for markup, put in as it is. Every marker must be there once.
export function fillPage(root, file, fills) {
  let html = fs.readFileSync(path.join(root, file), 'utf8');
  for (const [marker, value, kind] of fills) {
    if (html.split(marker).length !== 2) throw new Error(`${file} must hold ${marker} once`);
    const text = typeof value === 'function' ? value() : value;
    html = html.replace(marker, () => (kind === 'html' ? text : text.replace(/<\//g, '<\\/')));
  }
  return html;
}

// ---------------------------------------------------------------- an app's copies of this library

// Where an app keeps a library file ('core/png.mjs'): lib/png.mjs, flat.
export const libName = (f) => path.basename(f);

// Each file of files (paths in the library's src/) in the app's lib/:
// [{ file, lib, same, missing }], missing when the library has no such file.
// Files in lib/ that are not on the list come last, as { lib, stray: true }.
export function compareLibrary(appRoot, librarySrc, files) {
  const out = files.map((file) => {
    const from = path.join(librarySrc, file), to = path.join(appRoot, 'lib', libName(file));
    if (!fs.existsSync(from)) return { file, lib: 'lib/' + libName(file), same: false, missing: true };
    return { file, lib: 'lib/' + libName(file), same: fs.existsSync(to) && Buffer.compare(fs.readFileSync(from), fs.readFileSync(to)) === 0, missing: false };
  });
  const listed = new Set(files.map(libName));
  const dir = path.join(appRoot, 'lib');
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) if (!listed.has(n)) out.push({ lib: 'lib/' + n, stray: true });
  return out;
}

// Copies each file that differs into lib/; gives back one line for each file.
export function copyLibrary(appRoot, librarySrc, files) {
  fs.mkdirSync(path.join(appRoot, 'lib'), { recursive: true });
  return compareLibrary(appRoot, librarySrc, files).map((r) => {
    if (r.stray) return `${r.lib}: not one of the library files this app uses; left as it is`;
    if (r.missing) throw new Error(`${path.join(librarySrc, r.file)} is missing`);
    if (!r.same) fs.copyFileSync(path.join(librarySrc, r.file), path.join(appRoot, r.lib));
    return `${r.lib}: ${r.same ? 'already the same' : 'copied'} from ${r.file}`;
  });
}
