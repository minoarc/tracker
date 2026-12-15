// SPDX-License-Identifier: GPL-3.0-only
// The tracker's API: one table of tools that open, read, edit, undo and save
// a Minoarc song (.rsng). It has no browser code. Three hosts wrap it:
//
//   - the page (page/index.html), as document.minoarc.tracker, with the
//     page's own buttons going through the same session and undo;
//   - WebMCP in the browser (src/webmcp.js), for browser agents;
//   - the local MCP server (mcp/server.js), on Node, for Claude Code.
//
// A tool is { name, title, description, inputSchema, readOnly, run }.
// buildApi(host) gives { version, tools, call(name, input), webmcp, session,
// one method per tool }. Every call checks its input against the tool's
// schema and throws an Error with a plain message on bad input. Every
// method returns a Promise of plain JSON. Every edit is one undo step.
//
// The host can give:
//   session            the song being edited (apiSession()); a new one if left out
//   bank()             the General MIDI bank (gmBank), for MIDI files
//   load(path)         a file's bytes (Uint8Array), for openSong's path
//   save(bytes, opts)  writes the song: opts { path, fileName }; returns { fileName }
//   changed(info)      told after every edit: { tool }
//   engine()           the audio engine (sound.js soundEngine), for the sound tools
//   saveAudio(bytes, opts)  writes a WAV: opts { path, fileName }; returns { fileName, path }
//   tools              extra tools of the host (play, stop, …), the same shape

import { CH, COMMAND_NAMES, FILTERS, FX_LETTERS, INST_FIELDS, OP_FIELDS, WAVES, defaultInstruments, getField, noteName, setField } from './format.js';
import { NO_WAVE, OP_TABLE_SMOOTH, SAMPLE_FORMATS, TABLE_SHAPES, WAVE_SAMPLE, WAVE_TABLE, getU32, newTable, quantizeTable, setTableLength, setU32, shapeTable, waveUsers } from './waves.js';
import { EXTRA, PATCH_FIELDS, SWEEP_MODES, cellEmpty, decodeExtra, emptyCell, encodeExtra, newPattern, newSong, readSong, setChannels, setRows, writeSong } from './song.js';
import { isMod } from './mod.js';
import { isIt, isS3m, isXm, readMod, readTracked } from './tracked.js';
import { isMidi, readMidi } from './midi.js';
import { isSid, readSid } from './sid.js';
import { isGbs, readGbs, readGbsFile } from './gb.js';
import { isPt3, isYm, readPt3, readYm } from './ay.js';
import { isVgm, readVgm } from './vgm.js';
import { isNsf, isNsfe, readNsf, readNsfFile } from './nes.js';
import { isSpc, readSpc } from './snes.js';
import { SOUND_MAX_SECONDS, measurePlay, renderPlay, spectrogramPng, wavBytes } from './sound.js';

export const API_VERSION = '1.0.0';
export const UNDO_LIMIT = 200;
// The effects the effect column takes (the tracker writes these; the rest are read only).
export const FX_WRITABLE = [0, 1, 2, 3, 4, 10, 15];
// The files openSong takes, by kind.
export const OPEN_KINDS = ['rsng', 'mod', 's3m', 'xm', 'it', 'mid', 'midi', 'sid', 'vgm', 'vgz', 'nsf', 'nsfe', 'gbs', 'ym', 'pt3', 'spc'];

// ---------------------------------------------------------------- the session

// The song being edited, its file name, whether it has unsaved changes, and
// its undo steps. The page keeps its song here too, so its keys and the API
// share one undo.
export function apiSession(song = newSong(4), fileName = 'song.rsng') {
  return { song, fileName, path: null, dirty: false, undo: [] };
}

// A deep copy of song data: arrays, plain objects and typed arrays.
export function deepCopy(x) {
  if (ArrayBuffer.isView(x)) return x.slice();
  if (Array.isArray(x)) return x.map(deepCopy);
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, deepCopy(v)]));
  return x;
}

const SONG_INFO_KEYS = ['name', 'auth', 'licn', 'desc', 'date', 'bpm', 'tpb', 'ticksPerRow', 'rowsPerBeat', 'loop'];

// One undo step, taken before an edit: what the edit will change.
// parts: { info, order, patterns: [k…] or 'all', instruments: [k…], waves: [k…], merge }.
// Items added after it are dropped again by the undo (the list lengths are kept).
// merge: a key; an edit with the same key as the last step, within MERGE_MS,
// joins that step (typing a name is one step, not one a letter).
export const MERGE_MS = 2000;
export function remember(session, label, parts = {}) {
  const s = session.song, top = session.undo[session.undo.length - 1], now = Date.now();
  if (parts.merge && top && top.merge === parts.merge && now - top.time < MERGE_MS) { top.time = now; session.dirty = true; return top; }
  const pats = parts.patterns === 'all' ? s.patterns.map((_, k) => k) : parts.patterns || [];
  const step = {
    label, merge: parts.merge || null, time: now,
    lengths: { patterns: s.patterns.length, instruments: s.instruments.length, waves: s.waves.length },
    channels: s.channels, voices: s.voices.slice(),
    info: parts.info ? Object.fromEntries(SONG_INFO_KEYS.map((k) => [k, s[k]])) : null,
    order: parts.order ? { order: s.order.slice(), loop: s.loop } : null,
    patterns: pats.filter((k) => s.patterns[k]).map((k) => [k, deepCopy(s.patterns[k])]),
    instruments: (parts.instruments || []).filter((k) => s.instruments[k]).map((k) => [k, deepCopy(s.instruments[k])]),
    waves: (parts.waves || []).filter((k) => s.waves[k]).map((k) => [k, deepCopy(s.waves[k])]),
  };
  session.undo.push(step);
  if (session.undo.length > UNDO_LIMIT) session.undo.shift();
  session.dirty = true;
  return step;
}

// Undo the last step; its label, or null when there is none.
export function undoStep(session) {
  const step = session.undo.pop();
  if (!step) return null;
  const s = session.song;
  s.patterns.length = Math.min(s.patterns.length, step.lengths.patterns);
  s.instruments.length = Math.min(s.instruments.length, step.lengths.instruments);
  s.waves.length = Math.min(s.waves.length, step.lengths.waves);
  for (const [k, p] of step.patterns) s.patterns[k] = p;
  for (const [k, ins] of step.instruments) s.instruments[k] = ins;
  for (const [k, w] of step.waves) s.waves[k] = w;
  if (step.info) Object.assign(s, step.info);
  if (step.order) { s.order = step.order.order; s.loop = step.order.loop; }
  s.channels = step.channels; s.voices = step.voices;
  session.dirty = true;
  return step.label;
}

// ---------------------------------------------------------------- opening files

// What kind of file the bytes are: 'rsng' for a Minoarc song (by name), else
// the importer that takes it, or null.
export function fileKind(bytes, name = '') {
  if (/\.rsng$/i.test(name)) return 'rsng';
  return isMidi(bytes) ? 'midi' : isSid(bytes) ? 'sid' : isGbs(bytes) ? 'gbs' : isVgm(bytes) ? 'vgm' : isPt3(bytes) ? 'pt3'
    : isYm(bytes) ? 'ym' : isSpc(bytes) ? 'spc' : isNsf(bytes) || isNsfe(bytes) ? 'nsf'
    : isXm(bytes) || isS3m(bytes) || isIt(bytes) ? 'tracked' : isMod(bytes) ? 'mod' : null;
}

// How many songs a file of several songs holds (an NES tune, Game Boy music),
// with its own start song and the songs' titles; null for any other file.
export function fileSongs(buf, kind) {
  if (kind !== 'nsf' && kind !== 'gbs') return null;
  const t = kind === 'nsf' ? readNsfFile(buf) : readGbsFile(buf);
  return { count: t.songs, start: kind === 'nsf' ? t.start : t.first, titles: t.titles || [] };
}

// Any file the tracker opens, as a song: a Minoarc song read back, or another
// kind converted. options: { exact, song (1-based), bank (for MIDI) }.
export function readAnySong(buf, name, options = {}) {
  const bytes = new Uint8Array(buf), kind = fileKind(bytes, name);
  const opts = { exact: !!options.exact };
  if (options.song) opts.song = options.song;
  if (kind === 'midi') {
    if (!options.bank) throw new Error('This host has no General MIDI bank, so it cannot open MIDI files.');
    return { kind, song: readMidi(buf, Object.assign({ bank: options.bank }, opts)) };
  }
  const read = { mod: readMod, sid: readSid, vgm: readVgm, nsf: readNsf, gbs: readGbs, pt3: readPt3, ym: readYm, spc: readSpc, tracked: readTracked }[kind];
  if (read) return { kind, song: read(buf, opts) };
  try { return { kind: 'rsng', song: readSong(buf, opts) }; } catch (e) {
    throw new Error(`${name || 'The file'} is not a Minoarc song or a file the tracker can convert (${e.message}).`);
  }
}

// ---------------------------------------------------------------- base64 (no Buffer, no btoa: either side)

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export function toBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2], n = a << 16 | (b || 0) << 8 | (c || 0);
    out += B64[n >> 18 & 63] + B64[n >> 12 & 63] + (i + 1 < bytes.length ? B64[n >> 6 & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');
  }
  return out;
}
export function fromBase64(text) {
  const s = String(text).replace(/\s+/g, '').replace(/=+$/, '');
  if (/[^A-Za-z0-9+/]/.test(s) || s.length % 4 === 1) throw new Error('data is not base64.');
  const out = new Uint8Array(Math.floor(s.length * 3 / 4));
  let bits = 0, acc = 0, k = 0;
  for (const ch of s) {
    acc = acc << 6 | B64.indexOf(ch); bits += 6;
    if (bits >= 8) { bits -= 8; out[k++] = acc >> bits & 0xFF; }
  }
  return out;
}

// ---------------------------------------------------------------- input checks

// Checks a value against the part of JSON Schema the tools use: type,
// properties, required, additionalProperties: false, items, minItems,
// maxItems, enum, minimum, maximum, oneOf. Throws with a plain message.
export function checkInput(schema, value, where = 'input') {
  if (schema.oneOf) {
    const errors = [];
    for (const s of schema.oneOf) { try { checkInput(s, value, where); return; } catch (e) { errors.push([s, e.message]); } }
    // the message of the choice of the value's own type says what is wrong with it
    const own = errors.find(([s]) => s.type && [].concat(s.type).some((x) => x === typeof value || (x === 'integer' && typeof value === 'number')));
    throw new Error((own || errors[errors.length - 1])[1]);
  }
  const types = [].concat(schema.type || []);
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  const t = typeOf(value);
  if (types.length && !types.some((x) => x === t || (x === 'number' && t === 'integer')))
    throw new Error(`${where} must be ${types.map((x) => (x === 'integer' ? 'a whole number' : x === 'object' ? 'an object' : x === 'array' ? 'a list' : x === 'null' ? 'null' : 'a ' + x)).join(' or ')}.`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${where} must be one of: ${schema.enum.join(', ')}.`);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${where} must be a finite number.`);
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(`${where} must be ${schema.minimum} or more.`);
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(`${where} must be ${schema.maximum} or less.`);
  }
  if (typeof value === 'string' && schema.maxLength !== undefined && value.length > schema.maxLength)
    throw new Error(`${where} must be at most ${schema.maxLength} characters.`);
  if (t === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(`${where} must have at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}.`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(`${where} must have at most ${schema.maxItems} items.`);
    if (schema.items) value.forEach((v, i) => checkInput(schema.items, v, `${where}[${i}]`));
  }
  if (t === 'object') {
    const props = schema.properties || {};
    for (const k of schema.required || []) if (value[k] === undefined) throw new Error(`${where}.${k} is missing.`);
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (props[k]) checkInput(props[k], v, `${where}.${k}`);
      else if (schema.additionalProperties === false) throw new Error(`${where} has an unknown field "${k}".`);
    }
  }
}

// ---------------------------------------------------------------- notes, cells and extra commands as JSON

// "C-4", "C#4", "Db4", "C4", "C--" (octave -1), or a MIDI number -> 0-127.
export function parseNote(v) {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0 || v > 127) throw new Error(`Note ${v} is not a MIDI note 0-127.`);
    return v;
  }
  const m = /^([A-Ga-g])([#b-]?)(-1|--|\d)$/.exec(String(v).trim());
  if (!m) throw new Error(`"${v}" is not a note: write it as C-4, C#4 or a MIDI number.`);
  const pc = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  const octave = m[3] === '--' || m[3] === '-1' ? -1 : +m[3];
  const n = (octave + 1) * 12 + pc;
  if (n < 0 || n > 127) throw new Error(`Note ${v} is outside the MIDI range.`);
  return n;
}

const hexBytes = (r) => Array.from(r, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');

// An extra command (bytes) as JSON: { command: 'BEND', cents: 100 } or { raw: '15 01' }.
export function extraToJson(r) {
  const d = decodeExtra(r);
  if (!d) return { raw: hexBytes(r) };
  const out = Object.assign({ command: COMMAND_NAMES[d.op] }, d.values);
  if (d.op === CH.SWEEP) out.mode = SWEEP_MODES[d.values.mode] || d.values.mode;
  if (d.op === CH.PATCH || d.op === CH.SWEEP) {
    const f = PATCH_FIELDS.find((x) => x.off === d.values.field && !!x.word === !!(d.op === CH.SWEEP && d.values.word));
    if (f) out.fieldName = f.name;
  }
  return out;
}

// JSON -> an extra command's bytes, checked.
export function extraFromJson(x, where) {
  if (x.raw !== undefined) {
    const bytes = String(x.raw).trim().split(/[\s,]+/).filter(Boolean).map((h) => parseInt(h, 16));
    if (!bytes.length || bytes.some((b) => !(b >= 0 && b <= 255))) throw new Error(`${where}.raw must be bytes in hex, such as "13 64 00".`);
    return Uint8Array.from(bytes);
  }
  const op = COMMAND_NAMES.indexOf(String(x.command || '').toUpperCase());
  if (op < 0 || !EXTRA[op]) throw new Error(`${where}.command must be one of: ${Object.keys(EXTRA).map((k) => COMMAND_NAMES[k]).join(', ')}.`);
  const values = {};
  for (const [name, type] of EXTRA[op].args) {
    let v = x[name];
    if (type === 'mode') {
      v = typeof v === 'string' ? SWEEP_MODES.indexOf(v) : v === undefined ? 0 : v;
      if (!(v >= 0 && v <= 2)) throw new Error(`${where}.mode must be one of: ${SWEEP_MODES.join(', ')}.`);
      values.mode = v; values.word = !!x.word;
      continue;
    }
    if (type === 'field' && typeof v === 'string') {
      const word = op === CH.SWEEP && !!x.word;
      const f = PATCH_FIELDS.find((p) => p.name === v && !!p.word === word);
      if (!f) throw new Error(`${where}.field "${v}" is not an instrument field name (see getReference).`);
      v = f.off;
    }
    if (type === 'steps') {
      if (!Array.isArray(v) || v.length > 8 || v.some((s) => !Number.isInteger(s) || s < -128 || s > 127))
        throw new Error(`${where}.steps must be a list of up to 8 semitone steps, -128 to 127.`);
      values.steps = v; continue;
    }
    const range = { u8: [0, 255], field: [0, 111], i8: [-128, 127], u16: [0, 65535], i16: [-32768, 32767] }[type];
    if (v === undefined) throw new Error(`${where}.${name} is missing (${EXTRA[op].label}).`);
    if (!Number.isInteger(v) || v < range[0] || v > range[1]) throw new Error(`${where}.${name} must be a whole number ${range[0]} to ${range[1]}.`);
    values[name] = v;
  }
  if (op === CH.ARPEGGIO && values.rate === undefined) values.rate = 1;
  return encodeExtra(op, values);
}

// A cell as JSON, without the empty parts.
export function cellToJson(c, row, channel) {
  const out = { row, channel };
  if (!c) return out;
  if (c.note !== null) out.note = noteName(c.note);
  else if (c.off) out.note = 'off';
  if (c.inst !== null) out.instrument = c.inst;
  if (c.vol !== null) out.volume = c.vol;
  if (c.fx !== null) { out.effect = FX_LETTERS[c.fx]; out.param = c.param & 0xFF; }
  if (c.raw.length) out.before = c.raw.map(extraToJson);
  if (c.post && c.post.length) out.after = c.post.map(extraToJson);
  return out;
}

// ---------------------------------------------------------------- instruments as JSON

const waveName = (v) => WAVES[v] || String(v);
function fieldsToJson(bytes, fields, base = 0) {
  const out = {};
  for (const [n, off, t] of fields) {
    const v = getField(bytes, base + off, t);
    out[n] = n === 'wave' || /lfo\d_wave/.test(n) ? waveName(v) : n === 'filter_mode' ? FILTERS[v] || v : v;
  }
  return out;
}
export function instrumentToJson(song, k) {
  const ins = song.instruments[k];
  const operators = [0, 1, 2, 3].map((o) => {
    const op = fieldsToJson(ins.bytes, OP_FIELDS, 20 * o);
    const wv = ins.bytes[20 * o];
    if (wv === WAVE_TABLE || wv === WAVE_SAMPLE) {
      const w = getU32(ins.bytes, 20 * o + 16);
      op.waveNumber = w === NO_WAVE ? null : w;
      if (wv === WAVE_TABLE) op.smooth = !!(ins.bytes[20 * o + 6] & OP_TABLE_SMOOTH);
    }
    return op;
  });
  return { instrument: k, name: ins.name, fields: fieldsToJson(ins.bytes, INST_FIELDS), operators };
}

// A field value from JSON: a number, or a name for the wave and filter fields.
function fieldValue(name, type, v, where) {
  if (typeof v === 'string') {
    const list = name === 'wave' || /lfo\d_wave/.test(name) ? WAVES : name === 'filter_mode' ? FILTERS : null;
    const i = list ? list.indexOf(v) : -1;
    if (i < 0) throw new Error(`${where} "${v}" must be ${list ? 'one of: ' + list.join(', ') : 'a number'}.`);
    return i;
  }
  const range = { u8: [0, 255], i8: [-128, 127], u16: [0, 65535] }[type];
  if (!Number.isInteger(v) || v < range[0] || v > range[1]) throw new Error(`${where} must be a whole number ${range[0]} to ${range[1]}.`);
  return v;
}

// An operator set to a wavetable gets a table of its own when it has none;
// one set to a sample gets the song's first sample, or none (as the page does).
export function giveWave(song, ins, o) {
  const kind = ins.bytes[o * 20] === WAVE_TABLE ? 'table' : ins.bytes[o * 20] === WAVE_SAMPLE ? 'sample' : null;
  const w = song.waves[getU32(ins.bytes, o * 20 + 16)];
  if (kind === 'table' && !(w && w.kind === 'table')) setU32(ins.bytes, o * 20 + 16, song.waves.push(newTable()) - 1);
  if (kind === 'sample' && !(w && w.kind === 'sample')) {
    const k = song.waves.findIndex((x) => x.kind === 'sample');
    setU32(ins.bytes, o * 20 + 16, k >= 0 ? k : NO_WAVE);
  }
}

// Sets one operator field the way the page does: a change between pulse and
// another wave moves the width default, and a wavetable or sample gets its wave.
export function setOperatorField(song, ins, o, name, value) {
  const f = OP_FIELDS.find(([n]) => n === name);
  const off = 20 * o + f[1], was = getField(ins.bytes, off, f[2]);
  setField(ins.bytes, off, f[2], value);
  if (name === 'wave') {
    const w = 20 * o + 4, width = getField(ins.bytes, w, 'u16'), pulse = 3, now = ins.bytes[off];
    if (was === pulse && now !== pulse && width === 32768) setField(ins.bytes, w, 'u16', 0);
    if (was !== pulse && now === pulse && width === 0) setField(ins.bytes, w, 'u16', 32768);
    giveWave(song, ins, o);
  }
}

// ---------------------------------------------------------------- schemas

const int = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, description });
const str = (description, maxLength = 4096) => ({ type: 'string', maxLength, description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const NOTE_SCHEMA = { oneOf: [{ type: 'string', maxLength: 8 }, int(0, 127)], description: 'A note such as "C-4" or "C#4", a MIDI number, "off" (release) or null (no note)' };
const EXTRA_SCHEMA = { type: 'object', description: 'An extra command: { command: "BEND", cents: 100 } with the arguments getReference lists, or { raw: "13 64 00" }' };
const CELL_SCHEMA = obj({
  row: int(0, 255, 'Row in the pattern, from 0'),
  channel: int(0, 15, 'Channel, from 0'),
  clear: { type: 'boolean', description: 'Empty the cell first' },
  note: { oneOf: [{ type: 'null' }, NOTE_SCHEMA], description: NOTE_SCHEMA.description },
  instrument: { oneOf: [{ type: 'null' }, int(0, 255)], description: 'Instrument number (the song\'s are listed by getSong), or null' },
  volume: { oneOf: [{ type: 'null' }, int(0, 255)], description: 'Volume 0-255, or null' },
  effect: { oneOf: [{ type: 'null' }, { type: 'string', enum: FX_WRITABLE.map((d) => FX_LETTERS[d]) }], description: 'Effect column: 0 arpeggio, 1 slide up, 2 slide down, 3 slide to note, 4 vibrato, A volume slide, F tempo; or null' },
  param: int(0, 255, 'The effect\'s parameter, 0-255'),
  before: { type: 'array', maxItems: 32, items: EXTRA_SCHEMA, description: 'Extra commands before the note (replaces the list)' },
  after: { type: 'array', maxItems: 32, items: EXTRA_SCHEMA, description: 'Extra commands after the note (replaces the list)' },
}, ['row', 'channel']);
const OP_SCHEMA = { type: 'object', description: 'Operator fields by name (getReference lists them), and waveNumber for a wavetable or sample operator, smooth for a wavetable' };

// What to play, for the sound tools.
const PLAY_SCHEMA = {
  fromPosition: int(0, 255, 'Order position to start at (default 0)'),
  positions: int(1, 256, 'How many order positions of the play to render (default: to the end of the song, once round)'),
  seconds: { type: 'number', minimum: 0.05, maximum: SOUND_MAX_SECONDS, description: `At most this many seconds (default and limit ${SOUND_MAX_SECONDS})` },
  only: { type: 'boolean', description: 'Play only the position at fromPosition, once (as on repeat), not the song on from it' },
  channels: { type: 'array', minItems: 1, maxItems: 16, items: int(0, 15), description: 'Only these channels sound (the others keep their tempo changes)' },
};
async function renderFor(ctx, x) {
  if (!ctx.host.engine) throw new Error('This host has no audio engine.');
  const s = sessionOf(ctx).song;
  if (x.channels) for (const ch of x.channels) if (ch >= s.channels) throw new Error(`channel ${ch} is past the song's ${s.channels} channels.`);
  return renderPlay(await ctx.host.engine(), s, { from: x.fromPosition || 0, only: !!x.only, positions: x.positions, seconds: x.seconds, channels: x.channels });
}
const playJson = (play) => ({ seconds: Math.round(play.frames / play.rate * 1000) / 1000, rate: play.rate, ended: play.ended });

// ---------------------------------------------------------------- the tools

const sessionOf = (ctx) => ctx.session;
function patternAt(song, k) {
  if (!song.patterns[k]) throw new Error(`There is no pattern ${k}: the song has patterns 0-${song.patterns.length - 1}.`);
  return song.patterns[k];
}
function instrumentAt(song, k) {
  if (!song.instruments[k]) throw new Error(song.instruments.length ? `There is no instrument ${k}: the song has instruments 0-${song.instruments.length - 1}.` : 'The song has no instruments.');
  return song.instruments[k];
}
function waveAt(song, k, kind) {
  const w = song.waves[k];
  if (!w || (kind && w.kind !== kind)) throw new Error(`Wave ${k} is not a ${kind === 'table' ? 'wavetable' : kind === 'sample' ? 'sample' : 'wave'} of this song.`);
  return w;
}
function songSummary(session) {
  const s = session.song;
  return {
    fileName: session.fileName, dirty: session.dirty, undoSteps: session.undo.length,
    name: s.name, author: s.auth, licence: s.licn, description: s.desc, date: s.date,
    bpm: s.bpm, ticksPerBeat: s.tpb, ticksPerRow: s.ticksPerRow, rowsPerBeat: s.rowsPerBeat, channels: s.channels,
    order: s.order.slice(), loop: s.loop,
    patterns: s.patterns.map((p, k) => ({ pattern: k, rows: p.rows, name: p.name || '', cells: p.cells.reduce((n, col) => n + col.filter((c) => !cellEmpty(c)).length, 0) })),
    instruments: s.instruments.map((ins, k) => ({ instrument: k, name: ins.name })),
    waves: s.waves.map((w, k) => (w.kind === 'table' ? { wave: k, kind: 'table', name: w.name, steps: w.steps.length } : { wave: k, kind: 'sample', name: w.name, frames: w.frames, rate: w.rate })),
  };
}
function openResult(session, extra) {
  const s = session.song;
  return Object.assign({ fileName: session.fileName, name: s.name, channels: s.channels, patterns: s.patterns.length,
    orderLength: s.order.length, instruments: s.instruments.length }, extra);
}

export const API_TOOLS = [
  // -------------------------------------------------------------- reading
  {
    name: 'getSong', title: 'Get the song', readOnly: true,
    description: 'The open song: its name, author, licence, timing (bpm, ticks per beat, ticks per row, rows per beat), channels, order list and loop, and lists of its patterns, instruments and waves. Start here.',
    inputSchema: obj({}),
    run: (ctx) => songSummary(sessionOf(ctx)),
  },
  {
    name: 'getPattern', title: 'Get a pattern', readOnly: true,
    description: 'The cells of one pattern that are not empty, each with its row, channel, note, instrument, volume, effect and extra commands. Rows and channels count from 0.',
    inputSchema: obj({ pattern: int(0, 65535, 'Pattern number'), fromRow: int(0, 255, 'First row (default 0)'), rowCount: int(1, 256, 'Number of rows (default all)'), channel: int(0, 15, 'Only this channel') }, ['pattern']),
    run: (ctx, { pattern, fromRow = 0, rowCount = 256, channel }) => {
      const s = sessionOf(ctx).song, p = patternAt(s, pattern), cells = [];
      for (let r = fromRow; r < Math.min(p.rows, fromRow + rowCount); r++)
        for (let ch = 0; ch < s.channels; ch++) if ((channel === undefined || ch === channel) && !cellEmpty(p.cells[ch][r])) cells.push(cellToJson(p.cells[ch][r], r, ch));
      return { pattern, name: p.name || '', rows: p.rows, channels: s.channels, cells };
    },
  },
  {
    name: 'getInstrument', title: 'Get an instrument', readOnly: true,
    description: 'One instrument: its name, its whole-instrument fields (algorithm, filter, LFOs) and its four operators\' fields. getReference explains the fields.',
    inputSchema: obj({ instrument: int(0, 255, 'Instrument number') }, ['instrument']),
    run: (ctx, { instrument }) => { const s = sessionOf(ctx).song; instrumentAt(s, instrument); return instrumentToJson(s, instrument); },
  },
  {
    name: 'getWave', title: 'Get a wavetable or sample', readOnly: true,
    description: 'One of the song\'s waves: a wavetable with its steps (-32767 to 32767), or a sample\'s rate, root note, loop and length (not its frames), and the operators that use it.',
    inputSchema: obj({ wave: int(0, 65535, 'Wave number') }, ['wave']),
    run: (ctx, { wave }) => {
      const s = sessionOf(ctx).song, w = waveAt(s, wave);
      const usedBy = waveUsers(s, wave).map(([instrument, op]) => ({ instrument, operator: op }));
      return w.kind === 'table' ? { wave, kind: 'table', name: w.name, steps: Array.from(w.steps), usedBy }
        : { wave, kind: 'sample', name: w.name, frames: w.frames, rate: w.rate, root: w.root, loopStart: w.loopStart, loopLength: w.loopLength, format: SAMPLE_FORMATS[w.format] || w.format, usedBy };
    },
  },
  {
    name: 'getReference', title: 'Get the reference', readOnly: true,
    description: 'What the values mean: the effect column\'s effects, the extra commands and their arguments, the instrument and operator fields, the waves, filters, sweep modes, wavetable shapes, instrument presets and the file kinds openSong takes.',
    inputSchema: obj({}),
    run: () => ({
      effects: { 0: 'arpeggio +x +y semitones (param xy)', 1: 'slide up, param cents a tick', 2: 'slide down, param cents a tick', 3: 'slide to the note, param cents a tick', 4: 'vibrato, x*8 cents at y Hz (param xy)', A: 'volume slide, up x / down y (param xy)', F: 'tempo, param bpm' },
      extraCommands: Object.entries(EXTRA).map(([op, d]) => ({ command: COMMAND_NAMES[op], label: d.label, args: d.args.map(([name, type, unit]) => ({ name, type, unit })) })),
      patchFields: PATCH_FIELDS.map((f) => ({ field: f.off, name: f.name, word: !!f.word })),
      operatorFields: OP_FIELDS.map(([name, , type]) => ({ name, type })),
      instrumentFields: INST_FIELDS.map(([name, , type]) => ({ name, type })),
      waves: WAVES, filters: FILTERS, sweepModes: SWEEP_MODES, tableShapes: TABLE_SHAPES,
      presets: defaultInstruments().map((x) => x.name),
      fileKinds: OPEN_KINDS,
      notes: 'Notes are written C-4 (middle C, MIDI 60), C#4, or as MIDI numbers; "off" is a release. Rows, channels, patterns, instruments and waves count from 0.',
    }),
  },
  // -------------------------------------------------------------- the sound
  {
    name: 'analyseAudio', title: 'Analyse the sound', readOnly: true,
    description: 'Render the song with its own audio engine (faster than it plays, no speakers) and measure it: for each window (windowMs) its place in the song (order position, pattern, row), loudness (rmsDb, peakDb, dB below full scale), balance (-1 left … 1 right), main pitch (pitchHz, note, cents off it, clarity 0-1) and brightness (centroidHz); then note starts (time, place, note) and the whole play\'s peak, loudness, clipped frames and silent share. A mix of notes reports their common root as its pitch, so give channels to hear one channel alone. With channelsApart each channel is rendered alone and measured on its own.',
    inputSchema: obj(Object.assign({}, PLAY_SCHEMA, {
      windowMs: int(10, 2000, 'Window length in milliseconds (default 100; widened to keep at most 2000 windows)'),
      channelsApart: { type: 'boolean', description: 'Measure each of channels (or every channel) alone, one result each' },
    })),
    run: async (ctx, x) => {
      const opts = { windowMs: x.windowMs || 100 };
      if (!x.channelsApart) return measurePlay(await renderFor(ctx, x), opts);
      const list = x.channels || Array.from({ length: sessionOf(ctx).song.channels }, (_, i) => i);
      const out = [];
      for (const ch of list) out.push(Object.assign({ channel: ch }, measurePlay(await renderFor(ctx, Object.assign({}, x, { channels: [ch] })), opts)));
      return { channels: out };
    },
  },
  {
    name: 'spectrogram', title: 'Draw a spectrogram', readOnly: true,
    description: 'Render the song with its own audio engine and draw it as a spectrogram: a PNG (base64 in png) with time left to right, frequency upwards on a log scale (minHz to maxHz), loudness as colour (dark is quiet, then magenta, cyan and white), and a faint dotted line where each order position starts (listed in positions with its x). Harmonics, sweeps, envelopes and timing show in it.',
    inputSchema: obj(Object.assign({}, PLAY_SCHEMA, {
      width: int(16, 2000, 'Width in pixels (default 800)'), height: int(32, 1024, 'Height in pixels (default 256)'),
      minHz: int(10, 10000, 'Lowest frequency (default 40)'), maxHz: int(100, 24000, 'Highest frequency (default 16000)'),
    })),
    run: async (ctx, x) => {
      if ((x.minHz || 40) >= (x.maxHz || 16000)) throw new Error('minHz must be below maxHz.');
      const play = await renderFor(ctx, x);
      const sp = spectrogramPng(play, { width: x.width || 800, height: x.height || 256, minHz: x.minHz || 40, maxHz: x.maxHz || 16000 });
      return Object.assign(playJson(play), sp, { png: toBase64(sp.png) });
    },
  },
  {
    name: 'renderAudio', title: 'Render to a WAV file', readOnly: true,
    description: 'Render the song with its own audio engine to a 16-bit stereo WAV file at 48 kHz. With path (the local MCP server) it is written there; in the page it is downloaded; elsewhere a short one (up to 10 seconds) comes back as base64 in data.',
    inputSchema: obj(Object.assign({}, PLAY_SCHEMA, { path: str('Where to write it (only where the host writes files), ending in .wav') })),
    run: async (ctx, x) => {
      if (x.path !== undefined && !/\.wav$/i.test(x.path)) throw new Error('path must end in .wav.');
      const S = sessionOf(ctx), host = ctx.host;
      if (!host.saveAudio && x.path !== undefined) throw new Error('This host cannot write files by path: leave path out.');
      const play = await renderFor(ctx, x), wav = wavBytes(play);
      const fileName = (S.fileName || 'song.rsng').replace(/\.[^.]+$/, '') + '.wav';
      if (host.saveAudio) {
        const r = (await host.saveAudio(wav, { path: x.path === undefined ? null : x.path, fileName })) || {};
        return Object.assign(playJson(play), { saved: !r.cancelled, fileName: r.fileName || fileName, path: r.path, bytes: wav.length });
      }
      if (play.frames > 10 * play.rate) throw new Error('This host returns at most 10 seconds of sound: give seconds or positions.');
      return Object.assign(playJson(play), { fileName, bytes: wav.length, data: toBase64(wav) });
    },
  },
  // -------------------------------------------------------------- files
  {
    name: 'newSong', title: 'New song', readOnly: false,
    description: 'Start a new, empty song (one 64-row pattern, the preset instruments). Unsaved changes to the open song are lost; undo cannot bring them back.',
    inputSchema: obj({ channels: int(1, 16, 'Channels (default 4)') }),
    run: (ctx, { channels = 4 }) => {
      const S = sessionOf(ctx);
      Object.assign(S, apiSession(newSong(channels), 'song.rsng'));
      return songSummary(S);
    },
  },
  {
    name: 'openSong', title: 'Open a song', readOnly: false,
    description: 'Open a Minoarc song (.rsng), or convert a file of another kind (MOD, S3M, XM, IT, MIDI, SID, VGM, NSF, GBS, YM, PT3, SPC) into a new song. Give path (the local MCP server, a file under its folder) or data (base64) with name. A converted song is saved as a new .rsng, never over the file it came from. Unsaved changes are lost.',
    inputSchema: obj({
      path: str('A file path (only where the host reads files: the local MCP server)'),
      data: str('The file\'s bytes in base64', 64 * 1024 * 1024),
      name: str('The file name, for its kind (.rsng) and the new song\'s name', 255),
      exact: { type: 'boolean', description: 'Exact import: one tick a row, every per-frame change kept (default false: best effort on a row grid)' },
      song: int(1, 255, 'For a file of several songs (NSF, GBS): which one, from 1 (default the file\'s start song)'),
    }),
    run: async (ctx, input) => {
      const S = sessionOf(ctx), host = ctx.host;
      let bytes, name = input.name;
      if (input.path !== undefined) {
        if (!host.load) throw new Error('This host cannot open files by path: give data (base64) and name instead.');
        bytes = await host.load(input.path);
        if (!name) name = String(input.path).split(/[\\/]/).pop();
      } else if (input.data !== undefined) bytes = fromBase64(input.data);
      else throw new Error('Give path or data.');
      if (!name) throw new Error('Give name with data, such as "tune.mod".');
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const songs = fileSongs(buf, fileKind(new Uint8Array(buf), name));
      if (songs && input.song && input.song > songs.count) throw new Error(`${name} holds ${songs.count} songs.`);
      const { kind, song } = readAnySong(buf, name, { exact: input.exact, song: input.song, bank: host.bank && host.bank() });
      const imported = kind !== 'rsng', stem = name.replace(/\.[^.]+$/, '');
      if (imported && !song.name) song.name = stem;
      Object.assign(S, apiSession(song, imported ? stem + '.rsng' : name));
      S.path = imported ? null : input.path || null;
      S.dirty = imported;
      return openResult(S, { kind, imported, songs: songs ? songs.count : 1, notes: song.notes || [], lost: song.lost || [] });
    },
  },
  {
    name: 'saveSong', title: 'Save the song', readOnly: false,
    description: 'Save the song as a Minoarc song (.rsng). With path (the local MCP server) it is written there; in the page it is saved as the page saves; elsewhere the bytes come back as base64.',
    inputSchema: obj({ path: str('Where to write it (only where the host writes files), ending in .rsng') }),
    run: async (ctx, { path }) => {
      const S = sessionOf(ctx), host = ctx.host;
      const bytes = writeSong(S.song);
      if (path !== undefined && !/\.rsng$/i.test(path)) throw new Error('path must end in .rsng.');
      if (host.save) {
        const r = (await host.save(bytes, { path: path === undefined ? S.path || null : path, fileName: S.fileName })) || {};
        if (r.cancelled) return { saved: false, bytes: bytes.length };
        if (r.fileName) S.fileName = r.fileName;
        if (r.path) S.path = r.path;
        S.dirty = false;
        return { saved: true, fileName: S.fileName, path: r.path, bytes: bytes.length };
      }
      if (path !== undefined) throw new Error('This host cannot write files by path: leave path out to get the bytes.');
      S.dirty = false;
      return { saved: true, fileName: S.fileName, bytes: bytes.length, data: toBase64(bytes) };
    },
  },
  {
    name: 'undo', title: 'Undo', readOnly: false,
    description: 'Undo the last edit (the page\'s edits and the API\'s share one list).',
    inputSchema: obj({}),
    run: (ctx) => {
      const S = sessionOf(ctx), label = undoStep(S);
      if (!label) throw new Error('There is nothing to undo.');
      return { undone: label, undoSteps: S.undo.length };
    },
  },
  // -------------------------------------------------------------- the song
  {
    name: 'setSongInfo', title: 'Set the song\'s details and timing', readOnly: false,
    description: 'Change the song\'s name, author, licence, description, date, timing or number of channels. Only the fields given change. Fewer channels drop the cells of the channels removed.',
    inputSchema: obj({
      name: str('Name', 255), author: str('Author', 255), licence: str('Licence', 1024), description: str('Description'), date: str('Date, YYYY-MM-DD', 10),
      bpm: int(1, 65535, 'Beats a minute'), ticksPerBeat: int(1, 255, 'Ticks a beat'), ticksPerRow: int(1, 255, 'Ticks a row'), rowsPerBeat: int(1, 64, 'Rows a beat (only for the grid\'s lines)'),
      channels: int(1, 16, 'Channels'),
    }),
    run: (ctx, x) => {
      const S = sessionOf(ctx), s = S.song;
      if (x.date !== undefined && x.date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) throw new Error('date must be YYYY-MM-DD, or empty.');
      if (!Object.keys(x).length) throw new Error('Give at least one field to change.');
      remember(S, 'song details', { info: true, patterns: x.channels !== undefined ? 'all' : [], merge: 'info:' + Object.keys(x).sort().join() });
      const map = { name: 'name', author: 'auth', licence: 'licn', description: 'desc', date: 'date', bpm: 'bpm', ticksPerBeat: 'tpb', ticksPerRow: 'ticksPerRow', rowsPerBeat: 'rowsPerBeat' };
      for (const [k, v] of Object.entries(map)) if (x[k] !== undefined) s[v] = x[k];
      if (x.channels !== undefined) setChannels(s, x.channels);
      return songSummary(S);
    },
  },
  {
    name: 'setOrder', title: 'Set the order list', readOnly: false,
    description: 'Replace the order list (the patterns in the order they play) and, if given, the loop position (the order position the song loops back to, or -1 for no loop).',
    inputSchema: obj({ order: { type: 'array', minItems: 1, maxItems: 256, items: int(0, 65535), description: 'Pattern numbers' }, loop: int(-1, 255, 'Loop position, or -1') }),
    run: (ctx, { order, loop }) => {
      const S = sessionOf(ctx), s = S.song;
      if (!order && loop === undefined) throw new Error('Give order, loop or both.');
      const o = order || s.order;
      o.forEach((k, i) => { if (!s.patterns[k]) throw new Error(`order[${i}]: there is no pattern ${k}.`); });
      const l = loop === undefined ? Math.min(s.loop, o.length - 1) : loop;
      if (l >= o.length) throw new Error(`loop ${l} is past the end of the order list (${o.length} positions).`);
      remember(S, 'order list', { order: true });
      s.order = o.slice(); s.loop = l;
      return { order: s.order, loop: s.loop };
    },
  },
  // -------------------------------------------------------------- patterns
  {
    name: 'addPattern', title: 'Add a pattern', readOnly: false,
    description: 'Add a new empty pattern, or a copy of one, and optionally put it in the order list at a position. Returns its number.',
    inputSchema: obj({ rows: int(1, 256, 'Rows (default 64, or the copied pattern\'s)'), copyOf: int(0, 65535, 'Copy this pattern'), name: str('Name', 255), orderPosition: int(0, 256, 'Insert it into the order list here') }),
    run: (ctx, { rows, copyOf, name, orderPosition }) => {
      const S = sessionOf(ctx), s = S.song;
      if (s.patterns.length >= 65535) throw new Error('The song has the most patterns it can.');
      const src = copyOf === undefined ? null : patternAt(s, copyOf);
      if (orderPosition !== undefined && orderPosition > s.order.length) throw new Error(`orderPosition must be 0-${s.order.length}.`);
      remember(S, 'add pattern', { order: orderPosition !== undefined });
      const p = src ? deepCopy(src) : newPattern(rows || 64, s.channels);
      if (src && rows) setRows(p, rows);
      p.name = name !== undefined ? name : src && src.name ? src.name + ' copy' : '';
      const k = s.patterns.push(p) - 1;
      if (orderPosition !== undefined) { s.order.splice(orderPosition, 0, k); if (s.loop >= orderPosition) s.loop++; }
      return { pattern: k, rows: p.rows, order: s.order, loop: s.loop };
    },
  },
  {
    name: 'setPattern', title: 'Set a pattern\'s rows or name', readOnly: false,
    description: 'Change a pattern\'s number of rows (fewer rows drop the cells past the end) or its name.',
    inputSchema: obj({ pattern: int(0, 65535, 'Pattern number'), rows: int(1, 256, 'Rows'), name: str('Name', 255) }, ['pattern']),
    run: (ctx, { pattern, rows, name }) => {
      const S = sessionOf(ctx), p = patternAt(S.song, pattern);
      if (rows === undefined && name === undefined) throw new Error('Give rows, name or both.');
      remember(S, 'pattern', { patterns: [pattern], merge: rows === undefined ? 'pattern name:' + pattern : null });
      if (rows !== undefined) setRows(p, rows);
      if (name !== undefined) p.name = name;
      return { pattern, rows: p.rows, name: p.name };
    },
  },
  {
    name: 'setCells', title: 'Write cells', readOnly: false,
    description: 'Write cells of one pattern: notes, instruments, volumes, effects and extra commands. Only the fields given change (clear empties the cell first); null clears a field. All the cells are one undo step, and the whole list is checked before anything changes.',
    inputSchema: obj({ pattern: int(0, 65535, 'Pattern number'), cells: { type: 'array', minItems: 1, maxItems: 4096, items: CELL_SCHEMA, description: 'The cells' } }, ['pattern', 'cells']),
    run: (ctx, { pattern, cells }) => {
      const S = sessionOf(ctx), s = S.song, p = patternAt(s, pattern);
      // checked and worked out first, so a bad cell changes nothing
      const plans = cells.map((x, i) => {
        const where = `cells[${i}]`;
        if (x.row >= p.rows) throw new Error(`${where}: row ${x.row} is past the end of pattern ${pattern} (${p.rows} rows).`);
        if (x.channel >= s.channels) throw new Error(`${where}: channel ${x.channel} is past the song's ${s.channels} channels.`);
        const plan = { x };
        if (x.note !== undefined) plan.note = x.note === null ? null : x.note === 'off' ? 'off' : parseNote(x.note);
        if (x.before) plan.before = x.before.map((e, j) => extraFromJson(e, `${where}.before[${j}]`));
        if (x.after) plan.after = x.after.map((e, j) => extraFromJson(e, `${where}.after[${j}]`));
        if (x.effect !== undefined && x.effect !== null) plan.fx = FX_LETTERS.indexOf(x.effect.toUpperCase());
        return plan;
      });
      remember(S, 'cells', { patterns: [pattern] });
      for (const { x, note, before, after, fx } of plans) {
        const col = p.cells[x.channel];
        if (x.clear) col[x.row] = null;
        const c = col[x.row] || emptyCell();
        if (note !== undefined) {
          if (note === 'off') { c.note = null; c.off = true; c.inst = null; if (c.fx === 3) { c.fx = null; c.param = 0; } }
          else if (note === null) { c.note = null; c.off = false; if (c.fx === 3) { c.fx = null; c.param = 0; } }
          else { c.note = note; c.off = false; }
        }
        if (x.instrument !== undefined) c.inst = x.instrument;
        if (x.volume !== undefined) c.vol = x.volume;
        if (x.effect !== undefined) { c.fx = x.effect === null ? null : fx; if (x.effect === null) c.param = 0; }
        if (x.param !== undefined) { if (c.fx === null) c.fx = 0; c.param = x.param; }
        if (before) c.raw = before;
        if (after) c.post = after;
        col[x.row] = cellEmpty(c) ? null : c;
      }
      return { pattern, written: cells.length };
    },
  },
  {
    name: 'clearCells', title: 'Clear cells', readOnly: false,
    description: 'Empty a range of rows of one pattern, on all channels or one.',
    inputSchema: obj({ pattern: int(0, 65535, 'Pattern number'), fromRow: int(0, 255, 'First row (default 0)'), rowCount: int(1, 256, 'Rows (default to the end)'), channel: int(0, 15, 'Only this channel') }, ['pattern']),
    run: (ctx, { pattern, fromRow = 0, rowCount = 256, channel }) => {
      const S = sessionOf(ctx), s = S.song, p = patternAt(s, pattern);
      if (channel !== undefined && channel >= s.channels) throw new Error(`channel ${channel} is past the song's ${s.channels} channels.`);
      remember(S, 'clear cells', { patterns: [pattern] });
      let cleared = 0;
      for (let ch = 0; ch < s.channels; ch++) {
        if (channel !== undefined && ch !== channel) continue;
        for (let r = fromRow; r < Math.min(p.rows, fromRow + rowCount); r++) if (p.cells[ch][r]) { p.cells[ch][r] = null; cleared++; }
      }
      return { pattern, cleared };
    },
  },
  // -------------------------------------------------------------- instruments and waves
  {
    name: 'addInstrument', title: 'Add an instrument', readOnly: false,
    description: 'Add an instrument from a preset (getReference lists them) or as a copy of one of the song\'s. Returns its number.',
    inputSchema: obj({ preset: str('A preset\'s name', 64), copyOf: int(0, 255, 'Copy this instrument'), name: str('Name', 255) }),
    run: (ctx, { preset, copyOf, name }) => {
      const S = sessionOf(ctx), s = S.song;
      if (s.instruments.length >= 256) throw new Error('A song has 256 instruments at most.');
      let ins;
      if (copyOf !== undefined) { const c = instrumentAt(s, copyOf); ins = { name: c.name + ' copy', bytes: c.bytes.slice() }; }
      else {
        const all = defaultInstruments(), p = preset === undefined ? all[0] : all.find((x) => x.name.toLowerCase() === preset.toLowerCase());
        if (!p) throw new Error(`preset must be one of: ${all.map((x) => x.name).join(', ')}.`);
        ins = { name: p.name, bytes: p.bytes };
      }
      if (name !== undefined) ins.name = name;
      remember(S, 'add instrument');
      const k = s.instruments.push(ins) - 1;
      return instrumentToJson(s, k);
    },
  },
  {
    name: 'setInstrument', title: 'Set an instrument\'s fields', readOnly: false,
    description: 'Change an instrument\'s name, its whole-instrument fields (fields: { algorithm: 4, cutoff: 200, … }) and its operators\' fields (operators: list of up to 4, by operator, each { wave: "pulse", level: 200, … }; an empty {} leaves one as it is). Waves and filters can be given by name. An operator set to wavetable gets a table of its own.',
    inputSchema: obj({ instrument: int(0, 255, 'Instrument number'), name: str('Name', 255), fields: { type: 'object', description: 'Whole-instrument fields by name' }, operators: { type: 'array', maxItems: 4, items: OP_SCHEMA, description: 'Operators 1-4, in order' } }, ['instrument']),
    run: (ctx, { instrument, name, fields = {}, operators = [] }) => {
      const S = sessionOf(ctx), s = S.song, ins = instrumentAt(s, instrument);
      const instSet = Object.entries(fields).map(([n, v]) => {
        const f = INST_FIELDS.find(([m]) => m === n);
        if (!f) throw new Error(`fields.${n} is not an instrument field (see getReference).`);
        return [f, fieldValue(n, f[2], v, `fields.${n}`)];
      });
      const opSet = operators.map((op, o) => Object.entries(op).map(([n, v]) => {
        const where = `operators[${o}].${n}`;
        if (n === 'waveNumber') { if (v !== null) waveAt(s, v); return ['waveNumber', v]; }
        if (n === 'smooth') { if (typeof v !== 'boolean') throw new Error(`${where} must be true or false.`); return ['smooth', v]; }
        const f = OP_FIELDS.find(([m]) => m === n);
        if (!f) throw new Error(`${where} is not an operator field (see getReference).`);
        return [n, fieldValue(n, f[2], v, where)];
      }));
      if (name === undefined && !instSet.length && !opSet.some((x) => x.length)) throw new Error('Give name, fields or operators to change.');
      const nameOnly = !instSet.length && !opSet.some((x) => x.length);
      remember(S, 'instrument', { instruments: [instrument], merge: nameOnly ? 'instrument name:' + instrument : null });
      if (name !== undefined) ins.name = name;
      for (const [[, off, t], v] of instSet) setField(ins.bytes, off, t, v);
      opSet.forEach((list, o) => {
        // the wave first: it sets defaults the other fields may then change
        list.sort(([a], [b]) => (a === 'wave' ? -1 : b === 'wave' ? 1 : 0));
        for (const [n, v] of list) {
          if (n === 'waveNumber') {
            const kind = ins.bytes[o * 20] === WAVE_TABLE ? 'table' : ins.bytes[o * 20] === WAVE_SAMPLE ? 'sample' : null;
            if (!kind) throw new Error(`operators[${o}].waveNumber: operator ${o + 1} plays neither a wavetable nor a sample.`);
            if (v !== null && s.waves[v].kind !== kind) throw new Error(`operators[${o}].waveNumber: wave ${v} is not a ${kind === 'table' ? 'wavetable' : 'sample'}.`);
            setU32(ins.bytes, o * 20 + 16, v === null ? NO_WAVE : v);
          } else if (n === 'smooth') {
            ins.bytes[o * 20 + 6] = v ? ins.bytes[o * 20 + 6] | OP_TABLE_SMOOTH : ins.bytes[o * 20 + 6] & ~OP_TABLE_SMOOTH;
          } else setOperatorField(s, ins, o, n, v);
        }
      });
      return instrumentToJson(s, instrument);
    },
  },
  {
    name: 'setWavetable', title: 'Add or change a wavetable', readOnly: false,
    description: 'Change a wavetable, or add one when wave is left out: its steps (-32767 to 32767, 2-1024 of them), or a shape, a new length, rounding to a number of bits (4 Game Boy, 5 PC Engine, 8 Konami SCC), and its name. Give it to an operator with setInstrument (wave "wavetable", waveNumber).',
    inputSchema: obj({
      wave: int(0, 65535, 'Wave number (leave out to add a new wavetable)'),
      steps: { type: 'array', minItems: 2, maxItems: 1024, items: int(-32767, 32767), description: 'The steps' },
      shape: { type: 'string', enum: TABLE_SHAPES, description: 'A shape to draw' }, length: int(2, 1024, 'Number of steps'),
      bits: int(1, 15, 'Round the steps to this many bits'), name: str('Name', 255),
    }),
    run: (ctx, { wave, steps, shape, length, bits, name }) => {
      const S = sessionOf(ctx), s = S.song;
      if (wave !== undefined) waveAt(s, wave, 'table');
      const nameOnly = wave !== undefined && name !== undefined && !steps && !shape && !length && !bits;
      remember(S, wave === undefined ? 'add wavetable' : 'wavetable', { waves: wave === undefined ? [] : [wave], merge: nameOnly ? 'wave name:' + wave : null });
      const w = wave === undefined ? s.waves[s.waves.push(newTable(length || (steps ? steps.length : 32), shape || 'sine')) - 1] : s.waves[wave];
      if (steps) w.steps = Int16Array.from(steps);
      if (wave !== undefined && shape) shapeTable(w, shape);
      if (length && w.steps.length !== length) setTableLength(w, length);
      if (bits) quantizeTable(w, bits);
      if (name !== undefined) w.name = name;
      return { wave: s.waves.indexOf(w), kind: 'table', name: w.name, steps: Array.from(w.steps) };
    },
  },
  {
    name: 'setSample', title: 'Change a sample', readOnly: false,
    description: 'Change a sample\'s name, rate (frames a second at the root note), root note and loop (loopLength 0 plays it once).',
    inputSchema: obj({ wave: int(0, 65535, 'Wave number'), name: str('Name', 255), rate: int(1, 384000, 'Rate'), root: NOTE_SCHEMA, loopStart: int(0, 0x7FFFFFFF, 'First frame of the loop'), loopLength: int(0, 0x7FFFFFFF, 'Frames in the loop') }, ['wave']),
    run: (ctx, { wave, name, rate, root, loopStart, loopLength }) => {
      const S = sessionOf(ctx), s = S.song, w = waveAt(s, wave, 'sample');
      const ls = loopStart === undefined ? w.loopStart : loopStart, ll = loopLength === undefined ? w.loopLength : loopLength;
      if (ls > w.frames) throw new Error(`loopStart must be at most ${w.frames} (the sample's frames).`);
      if (ls + ll > w.frames) throw new Error(`The loop ends past the sample's ${w.frames} frames.`);
      const r = root === undefined ? w.root : parseNote(root);
      const nameOnly = name !== undefined && rate === undefined && root === undefined && loopStart === undefined && loopLength === undefined;
      remember(S, 'sample', { waves: [wave], merge: nameOnly ? 'wave name:' + wave : null });
      if (name !== undefined) w.name = name;
      if (rate !== undefined) w.rate = rate;
      w.root = r; w.loopStart = ls; w.loopLength = ll;
      return { wave, kind: 'sample', name: w.name, frames: w.frames, rate: w.rate, root: w.root, loopStart: w.loopStart, loopLength: w.loopLength };
    },
  },
];

// ---------------------------------------------------------------- the API object

// Everything as JSON (typed arrays as lists), so no host gets anything but plain data.
const plainJson = (x) => JSON.parse(JSON.stringify(x, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));

export function buildApi(host = {}) {
  const session = host.session || apiSession();
  const table = API_TOOLS.concat(host.tools || []);
  const names = new Set();
  for (const t of table) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(t.name)) throw new Error(`Tool name ${t.name} is not camelCase ASCII.`);
    if (names.has(t.name)) throw new Error(`Tool ${t.name} is defined twice.`);
    names.add(t.name);
  }
  const ctx = { session, host };
  const api = {
    version: API_VERSION,
    webmcp: null,
    tools: table.map(({ name, title, description, inputSchema, readOnly }) => ({ name, title, description, inputSchema, readOnly })),
    async call(name, input = {}) {
      const tool = table.find((t) => t.name === name);
      if (!tool) throw new Error(`There is no tool ${name}.`);
      if (input === null || input === undefined) input = {};
      checkInput(tool.inputSchema, input);
      const out = await tool.run(ctx, input);
      if (!tool.readOnly && host.changed) host.changed({ tool: name });
      return plainJson(out === undefined ? {} : out);
    },
  };
  for (const t of table) api[t.name] = (input) => api.call(t.name, input);
  Object.defineProperty(api, 'session', { value: session, enumerable: false });   // for the host, not part of the shape
  return api;
}
