// SPDX-License-Identifier: GPL-3.0-only
// lib/ holds byte-for-byte copies of files from minoarc/library: compared with
// the library folder beside this repository (../library/src, in its core/,
// browser/ and node/ parts) when it is there.
// CI has no such folder, so there the check is skipped and says so.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LIBRARY = path.resolve(ROOT, '..', 'library', 'src');
const FILES = fs.readdirSync(path.join(ROOT, 'lib'));
const PAGE = ['minoarc-store.js', 'minoarc-picker.js', 'minoarc-files.js'];     // kept in page/, also copies
if (!fs.existsSync(LIBRARY)) {
  console.log(`skipped: the shared library is not at ${LIBRARY}, so lib/ and page/ are not compared with it`);
  process.exit(0);
}
let failed = 0;
for (const [dir, list] of [['lib', FILES], ['page', PAGE]])
  for (const f of list) {
    const from = ['core', 'browser', 'node'].map((part) => path.join(LIBRARY, part, f)).find((p) => fs.existsSync(p));
    const same = !!from && Buffer.compare(fs.readFileSync(from), fs.readFileSync(path.join(ROOT, dir, f))) === 0;
    if (!same) { failed++; console.log(`FAIL ${dir}/${f} is not ${from ? 'the shared library\'s file byte for byte' : 'in the library\'s core/, browser/ or node/'}`); }
  }
console.log(`${FILES.length + PAGE.length - failed}/${FILES.length + PAGE.length} library copies match`);
if (failed) process.exit(1);
