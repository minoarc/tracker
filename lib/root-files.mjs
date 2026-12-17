// SPDX-License-Identifier: GPL-3.0-only
// Files for a local MCP server, kept inside one root folder.
//
// Node only (fs and path). Every path is taken relative to the root and
// refused if it leaves the root, before and after symbolic links are
// resolved (realpath). A tool may name the extensions it reads or writes, so
// no other kind of file is touched; a link to another kind of file is refused
// too. Nothing is written through a symbolic link. Files above 64 MB are not
// read. Nothing here runs a shell or uses the network.

import fs from 'fs';
import path from 'path';

export const MAX_READ = 64 * 1024 * 1024;

// { root, resolve(p, { exts, write }), read(p, exts) -> { bytes, path }, write(p, bytes, exts) -> { path, bytes } }
// exts: '.rgfx' or ['.png', '.bin']; left out, any extension. Paths given back are relative to the root, with /.
export function rootFiles(rootDir, { maxRead = MAX_READ } = {}) {
  let root;
  try { root = fs.realpathSync(path.resolve(rootDir)); } catch { throw new Error(`${rootDir} does not exist.`); }
  if (!fs.statSync(root).isDirectory()) throw new Error(`${rootDir} is not a folder.`);
  const inside = (p) => p === root || p.startsWith(root + path.sep);
  const shown = (real) => path.relative(root, real).split(path.sep).join('/');
  const list = (exts) => (exts == null ? null : [].concat(exts).map((e) => e.toLowerCase()));

  // The real path of a file inside the root, for reading (it must exist) or writing (its folder must).
  function resolve(p, { exts, write = false } = {}) {
    const ok = list(exts), kinds = ok && ok.join(' or ');
    const extOk = (f) => !ok || ok.includes(path.extname(f).toLowerCase());
    if (typeof p !== 'string' || !p.trim()) throw new Error('path must be a file path.');
    if (p.includes('\0')) throw new Error('path holds a NUL character.');
    const full = path.resolve(root, p);
    if (!extOk(full)) throw new Error(`${p}: this tool ${write ? 'writes' : 'reads'} ${kinds} files only.`);
    if (!inside(full)) throw new Error(`${p} is outside the root folder; paths must stay inside ${root}.`);
    let st = null;
    try { st = fs.lstatSync(full); } catch { /* not there yet */ }
    let real;
    if (st) {
      try { real = fs.realpathSync(full); } catch { throw new Error(`${p} is a link that leads nowhere.`); }
    } else {
      if (!write) throw new Error(`${p} does not exist.`);
      let dir;
      try { dir = fs.realpathSync(path.dirname(full)); } catch { throw new Error(`The folder of ${p} does not exist.`); }
      real = path.join(dir, path.basename(full));
    }
    if (!inside(real)) throw new Error(`${p} leads outside the root folder (through a link); paths must stay inside ${root}.`);
    if (!extOk(real)) throw new Error(`${p} leads to ${shown(real)}, which is not a ${kinds} file.`);
    if (st && !fs.statSync(real).isFile()) throw new Error(`${p} is not a file.`);
    if (write && st && st.isSymbolicLink()) throw new Error(`${p} is a symbolic link; files are not written through links.`);
    return real;
  }

  return {
    root,
    resolve,
    read(p, exts) {
      const real = resolve(p, { exts }), size = fs.statSync(real).size;
      if (size > maxRead) throw new Error(`${p} is ${size} bytes; files above ${maxRead} bytes are not read.`);
      return { bytes: new Uint8Array(fs.readFileSync(real)), path: shown(real) };
    },
    write(p, bytes, exts) {
      const real = resolve(p, { exts, write: true });
      fs.writeFileSync(real, bytes);
      return { path: shown(real), bytes: bytes.length };
    },
  };
}
