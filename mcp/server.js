#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// The Voices API (src/api.js) as a local MCP server, so Claude Code and
// other MCP clients can open, read, edit and save Minoarc songs:
//
//     node mcp/server.js --root <folder>
//
// It speaks MCP over stdio (JSON-RPC 2.0, one message a line) and is written
// by hand: Voices has no npm packages. It reads and writes files only
// inside the --root folder: a path that leads outside it, also through a
// symbolic link, is refused, and it never writes through a link. It keeps one
// song open at a time, as the page does. Messages go to stderr, never to
// stdout, which carries only the protocol.
//
// Claude Code: claude mcp add minoarc-voices -- node /path/to/voices/mcp/server.js --root /path/to/songs

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import R from '../src/index.js';
import { makeMcpHandler, serveMcpLines } from '../lib/mcp.mjs';
import { rootFiles } from '../lib/root-files.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BANK = path.join(HERE, 'banks', 'dmxopl3', 'DMXOPL3-by-sneakernets-GS.wopl');
const ENGINE = path.join(HERE, 'engine', 'player.wasm');
const USAGE = 'usage: node mcp/server.js --root <folder>';

const log = (text) => process.stderr.write(`minoarc-voices: ${text}\n`);

// A path given by the client, resolved against the root and checked to stay in it (lib/root-files.mjs).
export const rootPath = (root, given, { forWrite = false } = {}) => rootFiles(root).resolve(given, { write: forWrite });

export function makeHost(root) {
  const files = rootFiles(root);
  let bank = null, engine = null;
  const write = (bytes, given, what) => {
    if (!given) throw new Error(`Give path: where to write the ${what}.`);
    const r = files.write(given, bytes);
    return { fileName: path.basename(r.path), path: r.path };
  };
  return {
    bank: () => bank || (bank = R.gmBank(new Uint8Array(fs.readFileSync(BANK)).buffer)),
    engine: () => engine || (engine = R.soundEngine(fs.readFileSync(ENGINE))),
    saveAudio: async (bytes, { path: given }) => write(bytes, given, 'sound, ending in .wav'),
    load: async (given) => files.read(given).bytes,          // files above 64 MB are refused
    save: async (bytes, { path: given }) => write(bytes, given, 'song, ending in .rsng'),
  };
}

// handle(msg): one JSON-RPC message in, the reply out (null for a notification); lib/mcp.mjs.
export function makeServer(root) {
  const api = R.buildApi(makeHost(root));
  const handle = makeMcpHandler({ api, name: 'minoarc-voices', title: 'Minoarc Voices', version: api.version,
    instructions: 'Edits one Minoarc song (.rsng) at a time. Start with getSong and getReference; open files with openSong { path } and save with saveSong { path }. Paths are relative to the folder the server was started in, and cannot leave it.' });
  return { api, handle };
}

function main(argv) {
  let root = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && i + 1 < argv.length) root = argv[++i];
    else if (argv[i] === '-h' || argv[i] === '--help') { process.stderr.write(USAGE + '\n'); return; }
    else { process.stderr.write(`unknown argument ${argv[i]}\n${USAGE}\n`); process.exit(2); }
  }
  if (!root) { process.stderr.write(USAGE + '\n'); process.exit(2); }
  try { root = fs.realpathSync(root); } catch { process.stderr.write(`${root} does not exist\n`); process.exit(2); }
  if (!fs.statSync(root).isDirectory()) { process.stderr.write(`${root} is not a folder\n`); process.exit(2); }
  const { handle } = makeServer(root);
  log(`working in ${root}`);
  // one at a time, in order: the calls share one song
  serveMcpLines(handle, { input: process.stdin, write: (t) => process.stdout.write(t), log, onEnd: () => process.exit(0) });
}

const direct = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (direct) main(process.argv.slice(2));
