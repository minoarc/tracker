// SPDX-License-Identifier: GPL-3.0-only
// lib/ holds byte-for-byte copies of files from minoarc/library (the list is
// scripts/sync-library.mjs): compared with the library folder beside this
// repository (../library/src) when it is there, and nothing else is in lib/.
// CI has no such folder, so there the check is skipped and says so.
import fs from 'fs';
import { compareLibrary } from '../lib/build-tools.mjs';
import { FILES, LIBRARY, ROOT } from '../scripts/sync-library.mjs';

if (!fs.existsSync(LIBRARY)) {
  console.log(`skipped: the shared library is not at ${LIBRARY}, so lib/ is not compared with it`);
  process.exit(0);
}
const rows = compareLibrary(ROOT, LIBRARY, FILES), bad = rows.filter((r) => !r.same);
for (const r of bad) console.log(`FAIL ${r.lib} ${r.stray ? 'is not one of the library files in scripts/sync-library.mjs' : `is not the shared library's ${r.file} byte for byte (npm run sync-library)`}`);
console.log(`${rows.length - bad.length}/${rows.length} library copies match`);
if (bad.length) process.exit(1);
