// SPDX-License-Identifier: GPL-3.0-only
// Tests for the API (src/api.js), WebMCP (lib/webmcp.mjs) and the local MCP
// server (mcp/server.js), run by `npm test`, with Node:
//   1. every tool: what it reads and writes, as plain JSON;
//   2. bad input: refused with a plain message, and nothing changed;
//   3. undo: each edit one step, back to the song before, byte for byte;
//   4. open and save: a Minoarc song read back, a module converted, base64;
//   5. WebMCP: each of the three forms registered on fakes, in the agreed order;
//   6. the MCP server over stdio: initialize, tools/list, tools/call, files
//      inside --root only (no way out by .. or by a link);
//   7. the sound: the song rendered by its own engine, measured, drawn, written.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import R from '../src/index.js';
import { rootPath } from '../mcp/server.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'martin-galway');
let checks = 0, failed = 0;
const check = (ok, what) => { checks++; if (!ok) { failed++; console.log('FAIL', what); } };
const refuses = async (p, re, what) => {
  try { await p; check(false, `${what}: not refused`); } catch (e) { check(re.test(e.message), `${what}: "${e.message}"`); }
};
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const plain = (x) => JSON.stringify(x) === JSON.stringify(JSON.parse(JSON.stringify(x)));

// ---------------------------------------------------------------- 1. the tools
{
  const api = R.buildApi();
  check(api.version === R.API_VERSION && Array.isArray(api.tools) && api.webmcp === null, 'the API has version, tools and webmcp');
  const names = api.tools.map((t) => t.name);
  check(names.every((n) => /^[a-z][A-Za-z0-9]*$/.test(n)) && new Set(names).size === names.length, 'tool names are camelCase ASCII, unique');
  check(api.tools.every((t) => typeof api[t.name] === 'function' && t.title && t.description && t.inputSchema.type === 'object' && typeof t.readOnly === 'boolean'),
    'each tool has a method, title, description, object schema and readOnly');
  check(api.tools.every((t) => !('run' in t)), 'the tool list is data only (no run)');

  const s0 = await api.getSong();
  check(plain(s0) && s0.channels === 4 && s0.order.length === 1 && s0.patterns[0].rows === 64 && s0.instruments.length === 7 && !s0.dirty, 'getSong: a new song');
  const ref = await api.getReference();
  check(ref.extraCommands.some((c) => c.command === 'BEND') && ref.presets.includes('Square') && ref.fileKinds.includes('spc'), 'getReference');

  await api.setCells({ pattern: 0, cells: [
    { row: 0, channel: 0, note: 'C-4', instrument: 2, volume: 200, effect: '4', param: 0x35, after: [{ command: 'BEND', cents: 50 }] },
    { row: 1, channel: 0, note: 61 }, { row: 2, channel: 0, note: 'Db4' }, { row: 3, channel: 0, note: 'C--' },
    { row: 4, channel: 1, note: 'off' },
    { row: 5, channel: 2, before: [{ command: 'ARPEGGIO', rate: 2, steps: [0, 4, 7] }, { command: 'SWEEP', field: 'op 2 width (16-bit)', word: true, start: 32768, step: -64, low: 0, high: 255, mode: 'bounce' }] },
    { row: 6, channel: 3, before: [{ raw: '13 64 00' }] },
  ] });
  const p0 = await api.getPattern({ pattern: 0 });
  const at = (r, ch) => p0.cells.find((c) => c.row === r && c.channel === ch);
  check(at(0, 0).note === 'C-4' && at(0, 0).instrument === 2 && at(0, 0).volume === 200 && at(0, 0).effect === '4' && at(0, 0).param === 0x35, 'setCells: a full cell');
  check(at(0, 0).after[0].command === 'BEND' && at(0, 0).after[0].cents === 50, 'setCells: an extra command after the note');
  check(at(1, 0).note === 'C#4' && at(2, 0).note === 'C#4' && at(3, 0).note === 'C--', 'notes by number, flat and octave -1');
  check(at(4, 1).note === 'off', 'a release');
  check(at(5, 2).before[0].command === 'ARPEGGIO' && same(at(5, 2).before[0].steps, [0, 4, 7]), 'an arpeggio');
  check(at(5, 2).before[1].mode === 'bounce' && at(5, 2).before[1].word === true && at(5, 2).before[1].fieldName === 'op 2 width (16-bit)', 'a sweep by field name');
  check(at(6, 3).before[0].command === 'BEND' && at(6, 3).before[0].cents === 100, 'raw bytes, read back as the command they are');
  check(p0.cells.length === 7, 'getPattern: only cells that are not empty');
  const only = await api.getPattern({ pattern: 0, fromRow: 1, rowCount: 2, channel: 0 });
  check(only.cells.length === 2 && only.cells.every((c) => c.channel === 0 && c.row >= 1 && c.row <= 2), 'getPattern: rows and one channel');

  await api.setCells({ pattern: 0, cells: [{ row: 0, channel: 0, volume: null, effect: null }] });
  const c0 = (await api.getPattern({ pattern: 0, rowCount: 1 })).cells[0];
  check(c0.note === 'C-4' && c0.volume === undefined && c0.effect === undefined && c0.after.length === 1, 'setCells: only the fields given change; null clears one');
  await api.setCells({ pattern: 0, cells: [{ row: 0, channel: 0, clear: true, note: 'E-4' }] });
  const c1 = (await api.getPattern({ pattern: 0, rowCount: 1 })).cells[0];
  check(c1.note === 'E-4' && c1.instrument === undefined && !c1.after, 'setCells: clear empties the cell first');
  const cl = await api.clearCells({ pattern: 0, fromRow: 0, rowCount: 4, channel: 0 });
  check(cl.cleared === 4 && (await api.getPattern({ pattern: 0 })).cells.length === 3, 'clearCells');

  const info = await api.setSongInfo({ name: 'Test', author: 'Me', licence: 'CC0-1.0', bpm: 140, ticksPerRow: 3, channels: 6, date: '2026-12-15' });
  check(info.name === 'Test' && info.author === 'Me' && info.bpm === 140 && info.ticksPerRow === 3 && info.channels === 6 && info.dirty, 'setSongInfo');
  const ap = await api.addPattern({ rows: 32, name: 'B', orderPosition: 1 });
  check(ap.pattern === 1 && ap.rows === 32 && same(ap.order, [0, 1]), 'addPattern into the order');
  const cp = await api.addPattern({ copyOf: 0 });
  check(cp.pattern === 2 && (await api.getPattern({ pattern: 2 })).cells.length === 3, 'addPattern as a copy');
  check((await api.setPattern({ pattern: 1, rows: 16, name: 'Short' })).rows === 16, 'setPattern');
  const ord = await api.setOrder({ order: [0, 1, 2, 1], loop: 1 });
  check(same(ord.order, [0, 1, 2, 1]) && ord.loop === 1, 'setOrder');

  const ai = await api.addInstrument({ preset: 'saw bass', name: 'Bass' });
  check(ai.instrument === 7 && ai.name === 'Bass' && ai.operators[1].wave === 'saw', 'addInstrument from a preset');
  const ci = await api.addInstrument({ copyOf: 0 });
  check(ci.instrument === 8 && ci.name === 'Square copy', 'addInstrument as a copy');
  const si = await api.setInstrument({ instrument: 7, name: 'Bass 2', fields: { algorithm: 4, filter_mode: 'highpass' }, operators: [{}, { wave: 'pulse', level: 180 }] });
  check(si.name === 'Bass 2' && si.fields.algorithm === 4 && si.fields.filter_mode === 'highpass' && si.operators[1].wave === 'pulse' && si.operators[1].width === 32768 && si.operators[1].level === 180,
    'setInstrument: fields by name, a pulse gets its square width');
  const tw = await api.setInstrument({ instrument: 7, operators: [{}, { wave: 'wavetable', smooth: true }] });
  check(tw.operators[1].waveNumber === 0 && tw.operators[1].smooth && tw.operators[1].width === 0, 'setInstrument: a wavetable operator gets a table');
  const wt = await api.setWavetable({ wave: 0, shape: 'square', length: 16, bits: 4, name: 'Sq' });
  check(wt.steps.length === 16 && wt.name === 'Sq' && wt.steps[0] === 32767 && wt.steps[15] === -32767, 'setWavetable: shape, length, bits');
  const nw = await api.setWavetable({ steps: [0, 16000, 32767, 16000, 0, -16000, -32767, -16000] });
  check(nw.wave === 1 && nw.steps.length === 8, 'setWavetable: a new table from steps');
  check((await api.setInstrument({ instrument: 7, operators: [{}, { waveNumber: 1 }] })).operators[1].waveNumber === 1, 'setInstrument: waveNumber');
  const gw = await api.getWave({ wave: 1 });
  check(gw.kind === 'table' && gw.usedBy.length === 1 && gw.usedBy[0].instrument === 7 && gw.usedBy[0].operator === 1, 'getWave: steps and users');
  check((await api.getInstrument({ instrument: 7 })).operators[1].waveNumber === 1, 'getInstrument');
  check(plain(await api.getSong()), 'every result is plain JSON');
}

// ---------------------------------------------------------------- 2. bad input
{
  const api = R.buildApi();
  await api.setCells({ pattern: 0, cells: [{ row: 0, channel: 0, note: 'C-4' }] });
  const before = R.writeSong(api.session.song), steps = api.session.undo.length;
  await refuses(api.call('nope', {}), /There is no tool "nope"/, 'an unknown tool');
  await refuses(api.getPattern({ pattern: 'x' }), /pattern must be a whole number/, 'a string for a number');
  await refuses(api.getPattern({ pattern: 3 }), /no pattern 3/, 'a pattern that does not exist');
  await refuses(api.getPattern({ pattern: 0, rows: 3 }), /has no field "rows"/, 'an unknown field');
  await refuses(api.setCells({ pattern: 0 }), /cells is required/, 'a missing field');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, note: 'D-4' }, { row: 64, channel: 0, note: 'C-4' }] }), /row 64 is past the end/, 'a row past the end');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 4, note: 'C-4' }] }), /channel 4 is past/, 'a channel past the end');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, note: 'H-4' }] }), /not a note/, 'a bad note');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, instrument: 256 }] }), /must be from 0 to 255, not 256/, 'an instrument number past 255');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, effect: 'B' }] }), /effect must be one of/, 'an effect Voices does not write');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, before: [{ command: 'CALL' }] }] }), /command must be one of/, 'a structural command');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, before: [{ command: 'BEND' }] }] }), /cents is missing/, 'a command without its argument');
  await refuses(api.setCells({ pattern: 0, cells: [{ row: 1, channel: 0, before: [{ command: 'BEND', cents: 40000 }] }] }), /-32768 to 32767/, 'an argument out of range');
  await refuses(api.setOrder({ order: [0, 5] }), /no pattern 5/, 'an order with a missing pattern');
  await refuses(api.setOrder({ order: [0], loop: 2 }), /past the end of the order/, 'a loop past the order');
  await refuses(api.setSongInfo({}), /at least one field/, 'nothing to change');
  await refuses(api.setSongInfo({ date: '15.12.2026' }), /YYYY-MM-DD/, 'a bad date');
  await refuses(api.setSongInfo({ channels: 17 }), /must be from 1 to 16, not 17/, 'too many channels');
  await refuses(api.setInstrument({ instrument: 0, fields: { colour: 3 } }), /not an instrument field/, 'an unknown instrument field');
  await refuses(api.setInstrument({ instrument: 0, operators: [{ wave: 'organ' }] }), /must be one of: sine/, 'an unknown wave');
  await refuses(api.setInstrument({ instrument: 0, operators: [{ waveNumber: 0 }] }), /not a wave of this song/, 'a wave that does not exist');
  await refuses(api.addInstrument({ preset: 'Kazoo' }), /preset must be one of/, 'an unknown preset');
  await refuses(api.setWavetable({ wave: 0 }), /not a wavetable/, 'a wavetable that does not exist');
  await refuses(api.openSong({ data: 'AAAA' }), /Give name/, 'data without a name');
  await refuses(api.openSong({ path: 'x.rsng' }), /cannot open files by path/, 'a path where the host reads no files');
  await refuses(api.openSong({ name: 'x.bin', data: '!!' }), /data is not valid base64/, 'data that is not base64');
  await refuses(api.openSong({ name: 'x.bin', data: R.toBase64(new Uint8Array(40)) }), /not a Minoarc song/, 'a file of no known kind');
  await refuses(api.saveSong({ path: 'out.rsng' }), /cannot write files by path/, 'a save path where the host writes no files');
  check(same(R.writeSong(api.session.song), before) && api.session.undo.length === steps, 'refused calls changed nothing, not even the undo list');
}

// ---------------------------------------------------------------- 3. undo
{
  const changed = [];
  const api = R.buildApi({ changed: (x) => changed.push(x.tool) });
  const states = [R.writeSong(api.session.song)];
  const edits = [
    () => api.setCells({ pattern: 0, cells: [{ row: 2, channel: 1, note: 'G-3', instrument: 1 }] }),
    () => api.setSongInfo({ name: 'Undo me', bpm: 99, channels: 2 }),
    () => api.addPattern({ copyOf: 0, orderPosition: 1 }),
    () => api.setOrder({ order: [1, 0, 1], loop: 2 }),
    () => api.addInstrument({ preset: 'Triangle' }),
    () => api.setInstrument({ instrument: 0, operators: [{}, { wave: 'wavetable' }] }),
    () => api.setWavetable({ wave: 0, shape: 'saw' }),
    () => api.setPattern({ pattern: 0, rows: 8 }),
    () => api.clearCells({ pattern: 1 }),
  ];
  for (const e of edits) { await e(); states.push(R.writeSong(api.session.song)); }
  check(api.session.undo.length === edits.length && changed.length === edits.length, 'each edit is one undo step, and the host is told');
  await api.getSong(); await api.getPattern({ pattern: 0 });
  check(changed.length === edits.length, 'reading tells the host nothing');
  let all = true;
  for (let k = edits.length - 1; k >= 0; k--) { await api.undo(); if (!same(R.writeSong(api.session.song), states[k])) { all = false; console.log('undo differs at step', k); } }
  check(all, 'undo goes back through every edit, byte for byte');
  await refuses(api.undo(), /nothing to undo/, 'undo with nothing to undo');
  for (const name of ['T', 'Ty', 'Typ', 'Type']) await api.setSongInfo({ name });
  await api.setSongInfo({ bpm: 90 });
  check(api.session.undo.length === 2 && (await api.undo()) && api.session.song.name === 'Type' && (await api.undo()) && api.session.song.name === 'New song',
    'typing a name is one undo step; another field is its own');
  const shared = R.apiSession();
  R.remember(shared, 'page edit', { patterns: [0] });
  shared.song.patterns[0].cells[0][0] = Object.assign(R.deepCopy(shared.song.patterns[0].cells[0][1] || {}), { note: 60, off: false, inst: null, vol: null, fx: null, param: 0, raw: [], post: [] });
  const api2 = R.buildApi({ session: shared });
  check((await api2.undo()).undone === 'page edit' && !shared.song.patterns[0].cells[0][0], 'the page\'s edits and the API share one undo');
}

// ---------------------------------------------------------------- 4. open and save
{
  const api = R.buildApi();
  const file = fs.readdirSync(FIX).find((f) => f.endsWith('.rsng'));
  const bytes = new Uint8Array(fs.readFileSync(path.join(FIX, file)));
  const o = await api.openSong({ name: file, data: R.toBase64(bytes) });
  check(o.kind === 'rsng' && !o.imported && o.fileName === file && o.patterns > 0 && !api.session.dirty, 'openSong: a Minoarc song');
  const direct = R.writeSong(R.readSong(bytes.buffer.slice(0)));
  const saved = await api.saveSong({});
  check(saved.saved && same(R.fromBase64(saved.data), direct), 'saveSong: the same bytes as the library writes');
  check(same(R.fromBase64(R.toBase64(bytes)), bytes) && [0, 1, 2, 3, 4].every((n) => same(R.fromBase64(R.toBase64(bytes.subarray(0, n))), bytes.subarray(0, n))), 'base64 both ways');
  // a 4-channel ProTracker module, made here
  const mod = new Uint8Array(1084 + 1024);
  mod.set(Array.from('Test mod', (c) => c.charCodeAt(0)), 0);
  mod[950] = 1; mod[951] = 127; mod.set([77, 46, 75, 46], 1080);
  mod.set([0x01, 0xAC, 0x10, 0x00], 1084);   // C-2 (period 428), sample 1, row 0 channel 0
  const om = await api.openSong({ name: 'test.mod', data: R.toBase64(mod) });
  check(om.kind === 'mod' && om.imported && om.fileName === 'test.rsng' && api.session.dirty, 'openSong: a module, converted, saved as a new .rsng');
  check((await api.getPattern({ pattern: 0 })).cells.some((c) => c.row === 0 && c.channel === 0 && c.note), 'the module\'s note');
  const host = { saves: [], save: async (b, opts) => { host.saves.push([b, opts]); return { fileName: 'picked.rsng' }; } };
  const api3 = R.buildApi(host);
  const s3 = await api3.saveSong({});
  check(s3.saved && s3.fileName === 'picked.rsng' && !s3.data && host.saves.length === 1 && host.saves[0][1].fileName === 'song.rsng', 'saveSong through the host');
  const api4 = R.buildApi({ save: async () => ({ cancelled: true }) });
  await api4.setSongInfo({ name: 'x' });
  check(!(await api4.saveSong({})).saved && api4.session.dirty, 'a cancelled save leaves the song unsaved');
}

// ---------------------------------------------------------------- 5. WebMCP
{
  const api = R.buildApi();
  const got = [];
  const tm = { registerTool: (t, o) => { got.push([t, o]); return Promise.resolve(); } };
  const mc = { registerTool: () => { throw new Error('should not be used'); } };
  check(R.registerWebMcp(api, { window: { toolManager: tm, modelContext: mc }, navigator: { modelContext: mc } }).form === 'toolManager', 'WebMCP: toolManager first');
  check(got.length === api.tools.length && got.every(([t]) => t.naturalLanguageProperties && t.naturalLanguageProperties.inputSchema && t.naturalLanguageProperties.outputSchema &&
    typeof t.naturalLanguageProperties.annotations.readOnlyHint === 'boolean' && typeof t.execute === 'function' && !('description' in t)), 'WebMCP: the draft\'s shape');
  const song = await got.find(([t]) => t.name === 'getSong')[0].execute({});
  check(song.channels === 4, 'WebMCP: a tool runs through the API');
  for (const [where, scope] of [['navigator', (m) => ({ navigator: { modelContext: m } })], ['document', (m) => ({ document: { modelContext: m } })], ['window', (m) => ({ window: { modelContext: m } })]]) {
    const list = [];
    const used = R.registerWebMcp(api, scope({ registerTool: (t) => list.push(t) }));
    check(used.form === 'registerTool' && list.length === api.tools.length && list.every((t) => t.inputSchema && t.description && t.annotations), `WebMCP: registerTool on ${where}.modelContext`);
  }
  let provided = null;
  check(R.registerWebMcp(api, { navigator: { modelContext: { provideContext: (c) => { provided = c; } } } }).form === 'provideContext' && provided.tools.length === api.tools.length, 'WebMCP: provideContext last');
  check(R.registerWebMcp(api, {}).form === null && R.registerWebMcp(api, { window: {}, document: {}, navigator: {} }).form === null, 'WebMCP: none in this browser');
  const bad = [];
  check(R.registerWebMcp(api, { window: { toolManager: { registerTool: (t) => { bad.push(t); return Promise.reject(new Error('no')); } } } }).form === 'toolManager', 'WebMCP: a refused tool does not stop the rest');
  check(bad.length === api.tools.length, 'WebMCP: every tool offered');
  const mcl = [];
  R.registerWebMcp(api, { navigator: { modelContext: { registerTool: (t) => mcl.push(t) } } });
  const info = await mcl.find((t) => t.name === 'getSong').execute({});
  check(info.content[0].type === 'text' && info.structuredContent.channels === 4 && !info.isError, 'WebMCP: a result as MCP content');
  const err = await mcl.find((t) => t.name === 'getSong').execute({ nonsense: 1 });
  check(err.isError === true && err.content[0].text.includes('has no field'), 'WebMCP: a call that fails gives an error result, not a throw');
}

// ---------------------------------------------------------------- 6. the MCP server
{
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minoarc-mcp-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minoarc-out-')));
  try {
    const root = path.join(tmp, 'songs');
    fs.mkdirSync(root);
    const file = fs.readdirSync(FIX).find((f) => f.endsWith('.rsng'));
    fs.copyFileSync(path.join(FIX, file), path.join(root, 'in.rsng'));
    fs.writeFileSync(path.join(outside, 'secret.rsng'), fs.readFileSync(path.join(FIX, file)));
    fs.symlinkSync(path.join(outside, 'secret.rsng'), path.join(root, 'link.rsng'));
    fs.symlinkSync(outside, path.join(root, 'out'));
    check(rootPath(root, 'in.rsng') === path.join(root, 'in.rsng'), 'rootPath: a file in the root');
    for (const [p, re, what] of [['../x.rsng', /outside/, '..'], [path.join(outside, 'secret.rsng'), /outside/, 'an absolute path elsewhere'], ['link.rsng', /leads outside/, 'a link out'], ['out/secret.rsng', /leads outside/, 'a folder link out']])
      try { rootPath(root, p); check(false, `rootPath refuses ${what}`); } catch (e) { check(re.test(e.message), `rootPath refuses ${what}: ${e.message}`); }
    try { rootPath(root, 'link.rsng', { forWrite: true }); check(false, 'no write through a link'); } catch (e) { check(/link/.test(e.message), 'no write through a link'); }

    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js'), '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const waiting = new Map();
    child.stdout.on('data', (d) => {
      out += d;
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const m = JSON.parse(out.slice(0, nl)); out = out.slice(nl + 1);
        if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      }
    });
    let next = 1;
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 20000);
      waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
    try {
      const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      check(init.result.protocolVersion === '2025-06-18' && init.result.capabilities.tools && init.result.serverInfo.name === 'minoarc-voices', 'MCP: initialize');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const list = await rpc('tools/list', {});
      check(list.result.tools.length === R.API_TOOLS.length && list.result.tools.every((t) => t.inputSchema.type === 'object' && typeof t.annotations.readOnlyHint === 'boolean'), 'MCP: tools/list');
      const opened = await call('openSong', { path: 'in.rsng' });
      check(!opened.isError && opened.structuredContent.fileName === 'in.rsng' && JSON.parse(opened.content[0].text).patterns > 0, 'MCP: openSong by path');
      await call('setSongInfo', { name: 'Through MCP' });
      const saved = await call('saveSong', { path: 'out.rsng' });
      check(!saved.isError && saved.structuredContent.path === 'out.rsng' && R.readSong(new Uint8Array(fs.readFileSync(path.join(root, 'out.rsng'))).buffer).name === 'Through MCP', 'MCP: saveSong by path');
      for (const [args, what] of [[{ path: '../x.rsng' }, '..'], [{ path: 'link.rsng' }, 'a link out'], [{ path: path.join(outside, 'secret.rsng') }, 'an absolute path']]) {
        const r = await call('openSong', args);
        check(r.isError && /outside/.test(r.content[0].text), `MCP: openSong refuses ${what}`);
      }
      for (const [args, what] of [[{ path: '../escape.rsng' }, '..'], [{ path: 'out/escape.rsng' }, 'a folder link'], [{ path: 'link.rsng' }, 'a file link'], [{ path: 'x.txt' }, 'not .rsng']]) {
        const r = await call('saveSong', args);
        check(r.isError, `MCP: saveSong refuses ${what}`);
      }
      check(!fs.existsSync(path.join(tmp, 'escape.rsng')) && !fs.existsSync(path.join(outside, 'escape.rsng')) &&
        same(fs.readFileSync(path.join(outside, 'secret.rsng')), fs.readFileSync(path.join(FIX, file))), 'MCP: nothing written outside the root');
      const bad = await call('getPattern', { pattern: 999 });
      check(bad.isError && /no pattern 999/.test(bad.content[0].text), 'MCP: a tool error is a result with isError');
      check((await rpc('tools/call', { name: 'nope', arguments: {} })).error.code === -32602, 'MCP: an unknown tool');
      check((await rpc('no/such', {})).error.code === -32601, 'MCP: an unknown method');
      check(JSON.stringify((await rpc('ping', {})).result) === '{}', 'MCP: ping');
      const sg = await call('spectrogram', { positions: 1, width: 64, height: 32 });
      check(!sg.isError && sg.content[0].type === 'image' && sg.content[0].mimeType === 'image/png' && !('png' in sg.structuredContent) && sg.structuredContent.width === 64,
        'MCP: a spectrogram is an image the client can look at');
      const wav = await call('renderAudio', { positions: 1, path: 'in.wav' });
      check(!wav.isError && wav.structuredContent.path === 'in.wav' && fs.readFileSync(path.join(root, 'in.wav')).toString('latin1', 0, 4) === 'RIFF', 'MCP: renderAudio writes a WAV in the root');
      for (const [args, what] of [[{ positions: 1 }, 'no path'], [{ positions: 1, path: '../x.wav' }, '..'], [{ positions: 1, path: 'out/x.wav' }, 'a folder link'], [{ positions: 1, path: 'x.rsng' }, 'not .wav']])
        check((await call('renderAudio', args)).isError, `MCP: renderAudio refuses ${what}`);
      check(!fs.existsSync(path.join(tmp, 'x.wav')) && !fs.existsSync(path.join(outside, 'x.wav')), 'MCP: no WAV outside the root');
    } finally { child.stdin.end(); child.kill(); }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- 7. the sound
{
  const compiled = R.soundEngine(fs.readFileSync(path.join(ROOT, 'engine', 'player.wasm')));
  const engine = () => compiled;
  const api = R.buildApi({ engine });
  // A4 on channel 0 for rows 0-7, E5 on channel 1 from row 8; silence after row 16.
  await api.setPattern({ pattern: 0, rows: 32 });
  await api.setCells({ pattern: 0, cells: [
    { row: 0, channel: 0, note: 'A-4', instrument: 0 }, { row: 8, channel: 0, note: 'off' },
    { row: 8, channel: 1, note: 'E-5', instrument: 0 }, { row: 16, channel: 1, note: 'off' },
  ] });
  const song = await api.getSong();
  const a = await api.analyseAudio({ windowMs: 50 });
  const rowSeconds = 60 / (song.bpm * song.ticksPerBeat) * song.ticksPerRow;
  check(plain(a) && a.ended === 'end' && Math.abs(a.seconds - 32 * rowSeconds) < 0.02, `analyseAudio: the whole song, ${a.seconds} s`);
  const inRows = (lo, hi) => a.windows.filter((w) => w.row >= lo + 1 && w.row < hi - 1);
  check(inRows(0, 8).every((w) => w.note === 'A-4' && Math.abs(w.cents) < 10), 'analyseAudio: A-4 in rows 0-7');
  check(inRows(8, 16).every((w) => w.note === 'E-5'), 'analyseAudio: E-5 in rows 8-15');
  check(a.windows.filter((w) => w.row >= 24).every((w) => w.rmsDb < -60 && w.note === undefined), 'analyseAudio: silence at the end');
  check(a.onsets.some((o) => o.row === 0 && o.note === 'A-4') && a.onsets.some((o) => o.row === 8 && o.note === 'E-5'), 'analyseAudio: the two note starts, with their rows');
  check(a.windows.every((w) => w.orderPosition === 0 && w.pattern === 0), 'analyseAudio: each window has its place');
  check(a.peakDb < 0 && a.clippedFrames === 0, 'analyseAudio: peak and clipping');
  const apart = await api.analyseAudio({ channelsApart: true, channels: [0, 1], windowMs: 100 });
  const heard = (r) => new Set(r.windows.filter((w) => w.note).map((w) => w.note));
  check(apart.channels.length === 2 && same([...heard(apart.channels[0])], ['A-4']) && same([...heard(apart.channels[1])], ['E-5']), 'analyseAudio: each channel alone');
  const solo = await api.analyseAudio({ channels: [1] });
  check(solo.windows.filter((w) => w.row < 7).every((w) => w.rmsDb < -60), 'analyseAudio: channel 1 alone is silent while channel 0 plays');
  const cut = await api.analyseAudio({ seconds: 0.5 });
  check(cut.ended === 'seconds' && Math.abs(cut.seconds - 0.5) < 0.01, 'analyseAudio: seconds');
  await refuses(api.analyseAudio({ channels: [4] }), /past the song's 4 channels/, 'a channel past the song');
  await refuses(api.analyseAudio({ fromPosition: 3 }), /past the end of the order list/, 'an order position past the end');
  // tempo kept when its channel is silenced
  await api.setCells({ pattern: 0, cells: [{ row: 0, channel: 3, effect: 'F', param: song.bpm * 2 }] });
  const fast = await api.analyseAudio({ channels: [0] });
  check(Math.abs(fast.seconds - 16 * rowSeconds) < 0.02, `analyseAudio: a tempo change on a silenced channel still counts (${fast.seconds} s)`);
  await api.undo();

  const sg = await api.spectrogram({ width: 100, height: 64 });
  const png = R.fromBase64(sg.png);
  check(same([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]) && sg.width === 100 && sg.height === 64 && sg.positions[0].orderPosition === 0, 'spectrogram: a PNG');
  const dv = new DataView(png.buffer, png.byteOffset);
  check(dv.getUint32(16) === 100 && dv.getUint32(20) === 64 && png[24] === 8 && png[25] === 3, 'spectrogram: 8-bit palette, its size in the header');
  // the image data inflates back to rows of the right length
  const idat = (() => { let o = 8; for (;;) { const n = dv.getUint32(o), t = String.fromCharCode(...png.slice(o + 4, o + 8)); if (t === 'IDAT') return png.slice(o + 8, o + 8 + n); o += 12 + n; } })();
  check(R.inflateRaw(idat.slice(2, -4)).length === 64 * 101, 'spectrogram: its pixels inflate back');
  await refuses(api.spectrogram({ minHz: 5000, maxHz: 1000 }), /below maxHz/, 'minHz above maxHz');

  const w = await api.renderAudio({ positions: 1, seconds: 1 });
  const wb = R.fromBase64(w.data), wv = new DataView(wb.buffer, wb.byteOffset);
  check(String.fromCharCode(...wb.slice(0, 4)) === 'RIFF' && wv.getUint32(24, true) === 48000 && wv.getUint16(22, true) === 2 && wv.getUint32(40, true) === 48000 * 4 && w.bytes === wb.length,
    'renderAudio: one second of 16-bit stereo WAV');
  await api.setPattern({ pattern: 0, rows: 128 });
  await refuses(api.renderAudio({}), /at most 10 seconds/, 'a long WAV with no file to write');
  await api.undo();
  await refuses(api.renderAudio({ path: 'x.wav' }), /cannot write files/, 'a path where nothing is written');
  const saved = [];
  const api2 = R.buildApi({ engine, saveAudio: (bytes, o) => { saved.push([bytes.length, o]); return { fileName: o.fileName }; } });
  const r2 = await api2.renderAudio({ seconds: 0.25 });
  check(r2.saved && saved.length === 1 && saved[0][1].fileName === 'song.wav' && saved[0][1].path === null && !('data' in r2), 'renderAudio: handed to the host to save');
  check((await api.getSong()).dirty === true && !(await api.getSong()).name.includes('wav'), 'the sound tools change nothing');
  await refuses(R.buildApi().analyseAudio({}), /no audio engine/, 'a host with no engine');
}

console.log(`${checks - failed}/${checks} checks passed`);
process.exit(failed ? 1 : 0);
