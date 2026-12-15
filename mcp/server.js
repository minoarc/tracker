#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// The tracker's API (src/api.js) as a local MCP server, so Claude Code and
// other MCP clients can open, read, edit and save Minoarc songs:
//
//     node mcp/server.js --root <folder>
//
// It speaks MCP over stdio (JSON-RPC 2.0, one message a line) and is written
// by hand: the tracker has no npm packages. It reads and writes files only
// inside the --root folder: a path that leads outside it, also through a
// symbolic link, is refused, and it never writes through a link. It keeps one
// song open at a time, as the page does. Messages go to stderr, never to
// stdout, which carries only the protocol.
//
// Claude Code: claude mcp add minoarc-tracker -- node /path/to/tracker/mcp/server.js --root /path/to/songs

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import R from '../src/index.js';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BANK = path.join(HERE, 'banks', 'dmxopl3', 'DMXOPL3-by-sneakernets-GS.wopl');
const ENGINE = path.join(HERE, 'engine', 'player.wasm');
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FILE = 64 * 1024 * 1024;
const USAGE = 'usage: node mcp/server.js --root <folder>';

const log = (text) => process.stderr.write(`minoarc-tracker: ${text}\n`);

// The real path of p, which must be the root or inside it.
function inside(root, p) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

// A path given by the client, resolved against the root and checked to stay in it.
export function rootPath(root, given, { forWrite = false } = {}) {
  if (typeof given !== 'string' || !given.trim()) throw new Error('path is empty.');
  if (given.includes('\0')) throw new Error('path holds a NUL character.');
  const full = path.resolve(root, given);
  if (!inside(root, full)) throw new Error(`${given} is outside the folder this server works in.`);
  if (!forWrite) {
    let real;
    try { real = fs.realpathSync(full); } catch { throw new Error(`${given} does not exist.`); }
    if (!inside(root, real)) throw new Error(`${given} leads outside the folder this server works in.`);
    return real;
  }
  let parent;
  try { parent = fs.realpathSync(path.dirname(full)); } catch { throw new Error(`The folder of ${given} does not exist.`); }
  if (!inside(root, parent)) throw new Error(`${given} leads outside the folder this server works in.`);
  const target = path.join(parent, path.basename(full));
  let st = null;
  try { st = fs.lstatSync(target); } catch { /* a new file */ }
  if (st && st.isSymbolicLink()) throw new Error(`${given} is a symbolic link; the server does not write through links.`);
  if (st && !st.isFile()) throw new Error(`${given} is not a file.`);
  return target;
}

export function makeHost(root) {
  let bank = null, engine = null;
  const write = (bytes, given, what) => {
    if (!given) throw new Error(`Give path: where to write the ${what}.`);
    const p = rootPath(root, given, { forWrite: true });
    fs.writeFileSync(p, bytes);
    return { fileName: path.basename(p), path: path.relative(root, p) };
  };
  return {
    bank: () => bank || (bank = R.gmBank(new Uint8Array(fs.readFileSync(BANK)).buffer)),
    engine: () => engine || (engine = R.soundEngine(fs.readFileSync(ENGINE))),
    saveAudio: async (bytes, { path: given }) => write(bytes, given, 'sound, ending in .wav'),
    load: async (given) => {
      const p = rootPath(root, given);
      const st = fs.statSync(p);
      if (!st.isFile()) throw new Error(`${given} is not a file.`);
      if (st.size > MAX_FILE) throw new Error(`${given} is larger than ${MAX_FILE >> 20} MB.`);
      return new Uint8Array(fs.readFileSync(p));
    },
    save: async (bytes, { path: given }) => write(bytes, given, 'song, ending in .rsng'),
  };
}

// One JSON-RPC message in, the reply out (null for a notification).
export function makeServer(root) {
  const host = makeHost(root);
  const api = R.buildApi(host);
  const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
      return msg && msg.id !== undefined ? fail(msg.id, -32600, 'Invalid request') : null;
    const { id, method, params = {} } = msg;
    const notification = id === undefined || id === null;
    try {
      if (method === 'initialize') {
        const asked = params.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'minoarc-tracker', title: 'Minoarc tracker', version: api.version },
          instructions: 'Edits one Minoarc song (.rsng) at a time. Start with getSong and getReference; open files with openSong { path } and save with saveSong { path }. Paths are relative to the folder the server was started in, and cannot leave it.',
        });
      }
      if (method === 'ping') return notification ? null : reply(id, {});
      if (method.startsWith('notifications/')) return null;
      if (method === 'tools/list') {
        return reply(id, { tools: api.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: !!t.readOnly, destructiveHint: !t.readOnly, openWorldHint: false } })) });
      }
      if (method === 'tools/call') {
        if (!api.tools.some((t) => t.name === params.name)) return fail(id, -32602, `Unknown tool: ${params.name}`);
        try {
          const out = await api.call(params.name, params.arguments || {});
          if (typeof out.png === 'string') {          // a picture: as an image the client can look at, the rest as text
            const { png, ...rest } = out;
            return reply(id, { content: [{ type: 'image', data: png, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(rest) }], structuredContent: rest, isError: false });
          }
          return reply(id, { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false });
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      return notification ? null : fail(id, -32601, `Method not found: ${method}`);
    } catch (e) {
      return notification ? null : fail(id, -32603, e.message);
    }
  }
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
  let buffered = '', queue = Promise.resolve();
  const send = (m) => { if (m) process.stdout.write(JSON.stringify(m) + '\n'); };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffered += chunk;
    let nl;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      // one at a time, in order: the calls share one song
      queue = queue.then(() => (Array.isArray(msg) ? Promise.all(msg.map(handle)).then((r) => r.filter(Boolean)).then((r) => r.length && send(r)) : handle(msg).then(send)))
        .catch((e) => log(e.message));
    }
  });
  process.stdin.on('end', () => queue.then(() => process.exit(0)));
}

const direct = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (direct) main(process.argv.slice(2));
