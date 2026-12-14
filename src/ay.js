// SPDX-License-Identifier: GPL-3.0-only
// The AY-3-8910 / YM2149 sound chip (ZX Spectrum 128, Amstrad CPC, MSX,
// Atari ST) turned into a song: from YM files (.ym, the chip's registers
// recorded frame by frame, usually in an LHA archive: lha.js), Pro Tracker 3
// modules (.pt3, played here by a PT3 player) and VGM logs (vgm.js).
//
// As with SID tunes (sid.js), the registers are read as they stand each
// frame. The chip has three square channels, one noise generator any of
// them can mix in, and one hardware envelope any of them can take its volume
// from. Each square is a song channel and the noise a fourth, as loud as the
// loudest channel it is mixed into. A note is struck where a channel starts
// to sound, where its volume jumps up again (players shape each note's volume
// by hand, frame by frame: that becomes the channel's volume), where the
// envelope is restarted, or (from a PT3 module) where its pattern has a note;
// at the nearest pitch, with the pitch changes after it as bends. Each
// distinct sound is an instrument:
//   - a square: a pulse of even width; the noise: noise at the generator's rate;
//   - the hardware envelope: a single fall or rise becomes the instrument's
//     decay or attack; a repeating one slower than AY_BUZZ_HZ a tremolo (LFO 2
//     on volume); a faster one is heard as the waveform itself (the "buzzer"
//     basses): a saw or a triangle at the envelope's pitch.
// Channels A, B and C sit left, middle and right (the ABC stereo of the
// Spectrum 128 and the CPC). Samples played through the chip (YM5/YM6
// digidrums) are carried over on a channel of their own.

import { CH, INSTRUMENT_SIZE, msEnv, setField } from './format.js';
import { WAVE_SAMPLE, setU32 } from './waves.js';
import { bestEffort } from './song.js';
import { OP_SAMPLE_NEAREST } from './mod.js';
import { sidTiming } from './sid.js';
import { isLha, lhaExtract } from './lha.js';

export const AY_BUZZ_HZ = 30;                         // a repeating envelope this fast is a waveform, slower a tremolo
export const AY_HOLD = 3;                             // frames a new pitch must hold to be a new note (without pattern data)
export const AY_RISE = 2;                             // a volume this many steps up again strikes a new note
export const AY_X = [-64, 0, 64];                     // channels A, B, C: left, middle, right
export const AY_DIGI_RATE = 16000;

const ayAmp = (lvl) => (lvl > 0 ? 2 ** ((lvl - 15) / 2) : 0);           // about 3 dB a step
const ayGain = (a) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, 0.3 * a))));
const ayMidi = (hz) => 69 + 12 * Math.log2(hz / 440);
const ayLfoRate = (hz) => Math.max(0, Math.round(Math.min(255, 85 * Math.log10(hz / 0.05))));

// The envelope (shape, R13) as this synth can play it; one ramp of 16 steps takes 256 * period clocks.
const AY_ENV_NAMES = ['\\_', '\\_', '\\_', '\\_', '/_', '/_', '/_', '/_', '\\\\', '\\_', '\\/', '\\‾', '//', '/‾', '/\\', '/_'];
function ayEnv(shape, period, clock) {
  const ramp = 256 * Math.max(1, period) / clock, name = AY_ENV_NAMES[shape & 15];
  if (shape === 8 || shape === 12) return { kind: 'repeat', wave: 2, hz: 1 / ramp, name };
  if (shape === 10 || shape === 14) return { kind: 'repeat', wave: 1, hz: 1 / (2 * ramp), name };
  const kind = shape < 4 || shape === 9 ? 'fall' : shape === 11 ? 'fallHold' : shape === 13 ? 'riseHold' : 'rise';
  return { kind, ms: ramp * 1000, name };
}

// An instrument: one operator of `wave`, shaped by the envelope e (or none).
function ayInstrument(wave, ratio, e) {
  const b = new Uint8Array(INSTRUMENT_SIZE), o = 20;
  b[o] = wave; b[o + 1] = ratio; b[o + 3] = 255;
  if (wave === 3) setField(b, o + 4, 'u16', 32768);
  b[o + 14] = 255; b[o + 15] = msEnv(2.4);
  b[80] = 7; b[82] = 255;
  if (!e) return b;
  if (e.kind === 'fall') { b[o + 13] = msEnv(e.ms); b[o + 14] = 0; }
  else if (e.kind === 'rise') { b[o + 12] = msEnv(e.ms); b[o + 13] = 0; b[o + 14] = 0; }       // then silent at once
  else if (e.kind === 'riseHold') b[o + 12] = msEnv(e.ms);
  else if (e.kind === 'repeat') b.set([e.wave, 2, ayLfoRate(e.hz), 255, 0], 100);
  return b;
}
const ayEnvName = (e) => (!e ? '' : e.kind === 'repeat' ? `, envelope ${e.name} ${e.hz.toFixed(1)} Hz`
  : `, envelope ${e.name}${e.kind === 'fallHold' ? '' : ` ${Math.round(e.ms)} ms`}`);

// One channel (0-2) as it stands: what its square plays, and what it gives the noise.
function ayVoice(r, i, clock) {
  const tone = !((r[7] >> i) & 1), noise = !((r[7] >> (i + 3)) & 1), lvl = r[8 + i] & 15, envOn = (r[8 + i] & 16) !== 0;
  const period = ((r[2 * i + 1] & 15) << 8 | r[2 * i]) || 1, hz = clock / (16 * period);
  const e = envOn ? ayEnv(r[13] & 15, r[12] << 8 | r[11], clock) : null;
  const buzz = !!e && e.kind === 'repeat' && e.hz >= AY_BUZZ_HZ;
  const level = envOn ? 15 : lvl, plainEnv = buzz || (e && e.kind === 'fallHold') ? null : e;
  let sq = { on: false, midi: null, level: 0 };
  if (buzz && (tone || !noise)) sq = { on: true, midi: ayMidi(e.hz), level, mixed: tone,
    bytes: ayInstrument(e.wave, 2, null), name: `Buzzer (${e.wave === 2 ? 'saw' : 'triangle'})` };
  else if (tone && level && hz < 15000) sq = { on: true, midi: ayMidi(hz), level, hold: e && e.kind === 'fallHold',
    bytes: ayInstrument(3, 2, plainEnv), name: 'Square' + ayEnvName(plainEnv) };
  return { sq, noise: noise && level > 0, level, env: plainEnv, restartable: !!e && e.kind !== 'repeat' };
}

// The chip's four channels (squares A, B and C, the noise) in a recording, for
// a channel emitter (aySong's, or vgmSong's when the AY shares a VGM log with
// other chips): sound(t) what a channel plays in frame t, keyed(t, s, held,
// prev) whether a note is struck there. rec: { clock, regs (14 registers a
// frame, R13 the envelope shape last written), env (1 where R13 was written:
// the envelope restarts), keys (optional: bit i where channel i's pattern has
// a note), end }. stats counts what is approximated (ayLost).
export function ayParts(rec) {
  const { regs, clock } = rec, last = rec.end, keys = rec.keys || null, stats = { mixed: 0, hold: 0 };
  const voices = regs.slice(0, last).map((r) => [0, 1, 2].map((i) => ayVoice(r, i, clock)));
  // where each channel is struck anew: its pattern's note, the envelope restarted, or its volume jumping up again
  const attack = [0, 1, 2].map((i) => Uint8Array.from({ length: last }, (_, t) => {
    const v = voices[t][i];
    if (keys && (keys[t] >> i) & 1) return 1;
    if (rec.env[t] && v.restartable && (v.sq.on || v.noise)) return 1;
    if (keys || t < 2) return 0;
    const l0 = voices[t][i].level, l1 = voices[t - 1][i].level, l2 = voices[t - 2][i].level;
    return l1 > 0 && l0 - l1 >= AY_RISE && l1 <= l2 ? 1 : 0;
  }));
  // what a channel plays; while silent, what it played last (so nothing is patched between notes)
  const holder = (x, bytes, name) => {
    const was = { bytes, name, volume: 0 };
    return (on, midi, bytes, name, volume, extra) => {
      if (on) Object.assign(was, { bytes, name, volume });
      return Object.assign({ on, midi: on ? midi : null, bytes: was.bytes, name: was.name, volume: was.volume, x }, extra);
    };
  };
  const parts = [0, 1, 2].map((i) => {
    const out = holder(AY_X[i], ayInstrument(3, 2, null), 'Square');
    return { label: `square ${'ABC'[i]}`,
      sound: (t) => { const s = voices[t][i].sq; return out(s.on, s.midi, s.bytes, s.name, ayGain(ayAmp(s.level)), { mixed: s.mixed, hold: s.hold }); },
      keyed: (t, s, held, prev) => {
        // without pattern data, a jump in pitch is a new note when it holds AY_HOLD frames; quicker steps are arpeggios, bends
        let jump = !keys && held && s.on && prev !== null && Math.abs(s.midi - prev) >= 0.6;
        for (let j = 1; jump && j < AY_HOLD && t + j < last; j++) { const n = voices[t + j][i].sq; jump = n.on && Math.abs(n.midi - s.midi) < 0.6; }
        const strike = s.on && (!held || attack[i][t] === 1 || jump);
        if (strike && s.mixed) stats.mixed++;
        if (strike && s.hold) stats.hold++;
        return { strike, on: s.on };
      } };
  });
  const noise = holder(0, ayInstrument(4, 16, null), 'Noise');
  parts.push({ label: 'noise',
    sound: (t) => {
      const np = (regs[t][6] & 31) || 1, v = voices[t];
      let loud = -1;
      for (let i = 0; i < 3; i++) if (v[i].noise && (loud < 0 || v[i].level > v[loud].level)) loud = i;
      const e = loud < 0 ? null : v[loud].env;
      return noise(loud >= 0, ayMidi(clock / (16 * np) / 8), ayInstrument(4, 16, e), 'Noise' + ayEnvName(e), loud < 0 ? 0 : ayGain(ayAmp(v[loud].level)));
    },
    keyed: (t, s, held) => ({ strike: s.on && (!held || [0, 1, 2].some((i) => voices[t][i].noise && attack[i][t] === 1)), on: s.on }) });
  return { parts, stats };
}
export const ayLost = (stats) => [
  stats.mixed ? `A square mixed with a buzzer envelope plays as the buzzer alone (${stats.mixed} notes).` : '',
  stats.hold ? `The envelope that falls and then holds at full volume plays at full volume throughout (${stats.hold} notes).` : ''].filter(Boolean);

// The chip's registers as a VGM log writes them (vgm.js: command 0xA0), frame by frame.
export function ayRecorder() {
  const r = new Uint8Array(14), masks = [255, 15, 255, 15, 255, 15, 31, 63, 31, 31, 31, 255, 255, 15];
  const rec = { regs: [], env: [], writes: 0, second: 0, wrote13: 0 };
  rec.write = (reg, val) => {
    if (reg & 0x80) { rec.second++; return; }
    if (reg >= 14) return;
    r[reg] = val & masks[reg]; rec.writes++;
    if (reg === 13) rec.wrote13 = 1;
  };
  rec.snap = () => { rec.regs.push(Uint8Array.from(r)); rec.env.push(rec.wrote13); rec.wrote13 = 0; };
  return rec;
}

// The recording as a song: ayParts, and (YM5!, YM6!) the digidrums. rec as
// for ayParts, with hz, loop (a frame, or -1), drums, hits, lost. meta: name,
// auth, date, desc, what (said in the notes). options: exact.
export function aySong(rec, meta, options = {}) {
  const { hz, clock, loop } = rec, last = rec.end;
  const { tpb, bpm } = sidTiming(hz);
  const song = { name: meta.name || '', auth: meta.auth || '', licn: '', date: meta.date || '', desc: meta.desc || '',
    bpm, tpb, channels: 4, voices: Array.from({ length: 16 }, (_, i) => i), instruments: [], waves: [], patterns: [], order: [],
    loop: -1, notes: [], ticksPerRow: 1, rowsPerBeat: 4 };
  const instKey = new Map();
  const instrument = (bytes, name) => {
    const key = bytes.join(',');
    if (!instKey.has(key)) {
      if (song.instruments.length >= 255) return Math.max(0, song.instruments.findIndex((x) => x.name === name));   // full: the same kind
      instKey.set(key, song.instruments.length); song.instruments.push({ name, bytes });
    }
    return instKey.get(key);
  };
  const flat = [];
  const channel = (sound, keyed) => {
    const events = new Map();
    const add = (t, op, ...args) => { if (!events.has(t)) events.set(t, []); events.get(t).push({ op, args: Uint8Array.from(args) }); };
    let inst = -1, eff = null, note = -1, bend = 0, held = false, vol = -1, x = 0, prev = null;
    for (let t = 0; t < last; t++) {
      const f = sound(t), { strike, on } = keyed(t, f, held, prev);
      if (f.x !== x) { add(t, CH.POSITION, f.x & 0xFF, 0); x = f.x; }
      if (on && f.volume !== vol) { add(t, CH.VOLUME, f.volume); vol = f.volume; }
      if (strike) {
        if (held) add(t, CH.OFF);
        const k = instrument(f.bytes, f.name);
        if (k !== inst) { add(t, CH.INSTRUMENT, k); inst = k; eff = Uint8Array.from(song.instruments[k].bytes); }
        note = Math.max(0, Math.min(127, Math.round(f.midi))); add(t, CH.NOTE, note); held = true; bend = 0;
      } else if (held && !on) { add(t, CH.OFF); held = false; }
      else if (held) for (let i = 0; i < INSTRUMENT_SIZE; i++) if (eff[i] !== f.bytes[i]) { add(t, CH.PATCH, i, f.bytes[i]); eff[i] = f.bytes[i]; }
      if (held) {
        const c = Math.max(-32768, Math.min(32767, Math.round((f.midi - note) * 100)));
        if (c !== bend) { add(t, CH.BEND, c & 0xFF, (c >> 8) & 0xFF); bend = c; }
      }
      prev = on ? f.midi : null;
    }
    flat.push({ events, loopTick: loop, endTick: last });
  };
  const ay = ayParts(rec);
  for (const p of ay.parts) channel(p.sound, p.keyed);
  // samples (YM digidrums): a channel of their own, each drum an instrument, its replay rate the note
  const hits = (rec.hits || []).filter((h) => h.tick < last);
  if (hits.length) {
    const events = new Map(), instOf = new Map();
    events.set(0, [{ op: CH.VOLUME, args: Uint8Array.of(ayGain(1)) }]);
    let inst = -1;
    for (const h of hits) {
      if (!instOf.has(h.drum)) {
        const pcm = rec.drums[h.drum], w = song.waves.push({ kind: 'sample', name: `Digidrum ${h.drum + 1}`, frames: pcm.length,
          loopStart: 0, loopLength: 0, rate: Math.round(h.freq), root: 60, format: 1, data: pcm }) - 1;
        const b = new Uint8Array(INSTRUMENT_SIZE), o = 60;
        b[o] = WAVE_SAMPLE; b[o + 1] = 2; b[o + 3] = 255; b[o + 6] = OP_SAMPLE_NEAREST; b[o + 14] = 255; b[o + 15] = 32;
        setU32(b, o + 16, w); b[80] = 7; b[82] = 255;
        instOf.set(h.drum, { k: song.instruments.push({ name: `Digidrum ${h.drum + 1}`, bytes: b }) - 1, rate: Math.round(h.freq) });
      }
      const d = instOf.get(h.drum), cmds = events.get(h.tick) || [];
      if (d.k !== inst) { cmds.push({ op: CH.INSTRUMENT, args: Uint8Array.of(d.k) }); inst = d.k; }
      cmds.push({ op: CH.NOTE, args: Uint8Array.of(Math.max(0, Math.min(127, 60 + Math.round(12 * Math.log2(h.freq / d.rate))))) });
      events.set(h.tick, cmds);
    }
    flat.push({ events, loopTick: loop, endTick: last });
    song.channels = 5;
  }
  const out = bestEffort(song, flat, !!options.exact);
  const sec = (n) => `${(n / hz).toFixed(1)} s`;
  out.notes.unshift(`${meta.what}, read at ${+hz.toFixed(2)} frames a second, the chip at ${(clock / 1e6).toFixed(3)} MHz.`,
    loop >= 0 ? `It loops from ${sec(loop)}, ${sec(last - loop)} long.` : `It plays ${sec(last)} without a loop.`);
  out.notes.push('Channels 1-3 are the chip\'s squares A, B and C (left, middle, right), 4 its noise' +
    (hits.length ? `, 5 the digidrums: ${hits.length} hits, ${new Set(hits.map((h) => h.drum)).size} different.` : '.'));
  out.lost = ['The song is rebuilt from the chip\'s registers: its notes, instruments and patterns are worked out from ' +
    'the sound, not read from the original music data, so the patterns are not laid out as the composer wrote them.'];
  out.lost.push(...ayLost(ay.stats));
  out.lost.push(...(rec.lost || []));
  return out;
}

// ---------------------------------------------------------------- YM files

const YM_IDS = ['YM2!', 'YM3!', 'YM3b', 'YM5!', 'YM6!'];
const YM_MFP_PREDIV = [0, 4, 10, 16, 50, 64, 100, 200], YM_MFP_CLOCK = 2457600;
const ymId = (d) => (d.length >= 4 ? String.fromCharCode(d[0], d[1], d[2], d[3]) : '');
const ymAny = (d) => YM_IDS.includes(ymId(d)) || ['YM4!', 'YMT1', 'YMT2', 'MIX1'].includes(ymId(d));

export const isYm = (b) => {
  const d = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (isLha(d)) { try { return ymAny(lhaExtract(d).data); } catch { return false; } }
  return ymAny(d);
};

// The frames of a YM file (LHA-packed or not) as a recording for aySong.
export function readYmFile(buf) {
  let d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (isLha(d)) d = lhaExtract(d).data;
  const id = ymId(d);
  if (!YM_IDS.includes(id)) throw new Error(ymAny(d) ? `${id} files are not supported (only YM2!, YM3!, YM3b, YM5! and YM6!)` : 'not a YM file');
  const be32 = (o) => (d[o] << 24 | d[o + 1] << 16 | d[o + 2] << 8 | d[o + 3]) >>> 0, be16 = (o) => d[o] << 8 | d[o + 1];
  let n, loop = 0, hz = 50, clock = 2000000, attr = 1, base = 4, size = 14, drums = [], name = '', auth = '', comment = '';
  if (id === 'YM5!' || id === 'YM6!') {
    if (String.fromCharCode(...d.subarray(4, 12)) !== 'LeOnArD!') throw new Error('not a valid YM file');
    n = be32(12); attr = be32(16); clock = be32(22) || 2000000; hz = be16(26) || 50; loop = be32(28);
    let o = 34 + be16(32);
    for (let k = be16(20); k > 0; k--) {
      const len = be32(o), raw = d.subarray(o + 4, o + 4 + len), pcm = new Uint8Array(raw.length);
      const val = attr & 4 ? (x) => ayAmp(x & 15) : attr & 2 ? (x) => ((x << 24 >> 24) + 128) / 255 : (x) => x / 255;
      const mean = raw.reduce((s, x) => s + val(x), 0) / Math.max(1, raw.length);
      raw.forEach((x, j) => { pcm[j] = Math.max(-128, Math.min(127, Math.round((val(x) - mean) * 254))) & 0xFF; });
      drums.push(pcm); o += 4 + len;
    }
    const nt = () => { let s = ''; while (o < d.length && d[o]) s += String.fromCharCode(d[o++]); o++; return s.trim(); };
    name = nt(); auth = nt(); comment = nt();
    base = o; size = 16;
  } else {
    n = Math.floor((d.length - 4) / 14);
    if (id === 'YM3b') { const le = (d[d.length - 4] | d[d.length - 3] << 8 | d[d.length - 2] << 16 | d[d.length - 1] << 24) >>> 0; loop = le; }
  }
  if (base + n * size > d.length) throw new Error('the YM file is cut off');
  const at = attr & 1 ? (f, r) => d[base + r * n + f] : (f, r) => d[base + f * size + r];
  const regs = [], env = new Uint8Array(n), hits = [], lost = [], fx = { sid: 0, sinus: 0, sync: 0, madmax: 0 };
  const silent = [0, 0, 0];                            // frames each channel still plays a digidrum
  let shape = 0, r11 = 0, r12 = 0;
  for (let f = 0; f < n; f++) {
    const raw = Array.from({ length: size }, (_, r) => at(f, r)), r = new Uint8Array(14);
    for (let k = 0; k < 11; k++) r[k] = raw[k];
    r[1] &= 15; r[3] &= 15; r[5] &= 15; r[6] &= 31; r[7] &= 63; r[8] &= 31; r[9] &= 31; r[10] &= 31;
    if (id === 'YM2!') {                               // Mad Max's driver: an envelope write is always shape 10, period R11
      if (raw[13] !== 0xFF) { r11 = raw[11]; r12 = 0; shape = 10; env[f] = 1; }
      if (raw[10] & 0x80) { fx.madmax++; r[10] = 0; }  // a digidrum of the driver's own on channel C
    } else {
      r11 = raw[11]; r12 = raw[12];
      if (raw[13] !== 0xFF) { shape = raw[13] & 15; env[f] = 1; }
    }
    r[11] = r11; r[12] = r12; r[13] = shape;
    const effect = (code, prediv, cnt, type) => {
      const voice = ((code >> 4) & 3) - 1, p = YM_MFP_PREDIV[(prediv >> 5) & 7] * cnt;
      if (voice < 0) return;
      if (type === 1) {
        const drum = raw[8 + voice] & 31;
        if (drum < drums.length && p) {
          const freq = YM_MFP_CLOCK / p;
          hits.push({ tick: f, drum, freq });
          silent[voice] = Math.max(1, Math.ceil(drums[drum].length / freq * hz));
        }
      } else if (type === 0) fx.sid++; else if (type === 2) fx.sinus++; else fx.sync++;
    };
    if (id === 'YM5!') { effect(raw[1], raw[6], raw[14], 0); effect(raw[3], raw[8], raw[15], 1); }
    else if (id === 'YM6!') { effect(raw[1], raw[6], raw[14], raw[1] >> 6); effect(raw[3], raw[8], raw[15], raw[3] >> 6); }
    for (let v = 0; v < 3; v++) if (silent[v] > 0) { r[8 + v] = 0; silent[v]--; }
    regs.push(r);
  }
  if (fx.sid) lost.push(`SID-voice effects are not carried over (${fx.sid} frames): those notes play as plain squares.`);
  if (fx.sinus) lost.push(`Sinus-SID effects are not carried over (${fx.sinus} frames).`);
  if (fx.sync) lost.push(`Sync-buzzer effects are not carried over (${fx.sync} frames).`);
  if (fx.madmax) lost.push(`The Mad Max driver's own digidrums are not carried over (${fx.madmax} frames).`);
  return { id, hz, clock, regs, env, keys: null, loop: loop < n ? loop : 0, end: n, drums, hits, lost, name, auth, comment };
}

// A YM file as a song. options: seconds (a fixed length, no loop), exact.
export function readYm(buf, options = {}) {
  const rec = readYmFile(buf);
  if (options.seconds) { rec.end = Math.min(rec.end, Math.max(1, Math.round(options.seconds * rec.hz))); rec.loop = -1; }
  const what = `A YM file (${rec.id}${rec.id === 'YM5!' || rec.id === 'YM6!' ? '' : ', Atari ST'})`;
  return aySong(rec, { name: rec.name, auth: rec.auth, desc: rec.comment, what }, options);
}

// ---------------------------------------------------------------- Pro Tracker 3 modules

// The note tables (periods for notes C-1 to B-8): 0 Pro Tracker, 1 Sound Tracker, 2 ASM / PSC, 3 "real";
// tables 0, 2 and 3 changed with version 3.4 (as in Sergey Bulba's PT3 player).
const pt3Table = (s) => Uint16Array.from(s.match(/.{3}/g), (h) => parseInt(h, 16));
const PT3_TABLES = {
  pt33: pt3Table('C21B73ACEA339A09168938187A47366CE66D6105B95675194D048B44940C3D239B3673363082DC2B328C2682452242061E91CD1B319B18416E1591461341221121030F40E60D90CD' +
    '0C20B70AC0A309A09108908107A07306C06606105B05605104D04804404003D03903603303002D02B02802602402202001E01C01B01901801601501401301201101000F00E00D00C'),
  pt34: pt3Table('C22B73ACFA339A19178948197A47376CF66D6115BA56751A4D048B44A40C3D239B3673373082DD2B428D2682462252061E91CE1B419B18416E15A1461341231121030F50E70DA0CE' +
    '0C20B70AD0A309A09108908207A07306D06706105C05605204D04904504103D03A03603303102E02B02902702402202001F01D01B01A01801701601401301201101000F00E00D00C'),
  st: pt3Table('EF8E10D60C80BD8B28A889F09608E08587E077C7086B06405EC5945444F84B047042C3FD3BE3843583202F62CA2A227C2582382161F81DF1C21AC19017B16515113E12C11C10A0FC' +
    '0EF0E10D60C80BD0B20A809F09608E08507E07707006B06405E05905404F04B04704203F03B03803503202F02C02A02702502302101F01D01C01A01901701601501301201101000F'),
  asm33: pt3Table('D3EC80BCCB22A829EC95C8D68587E076E70469F6405E65915414F64AE46B42C3F03B738234F3202F32C82A127B2572362161F81DC1C11A819017916415013D12C11B10B0FC0EE0E0' +
    '0D40C80BD0B20A809F09608D08507E07707006A06405E05905405004B04704303F03C03803503202F02D02A02802602402202001E01D01B01A01901801501401301201101000F00E'),
  asm34: pt3Table('D10C55BA4AFCA5F9CA93D8B883B7C57556EC68862A5D257E52F4E549E45C41D3E23AB3763443152E92BF29827224F22E20F1F11D51BB1A218B17416014C1391281171070F90EB0DD' +
    '0D10C50BA0B00A609D09408C08407C07506F06906305D05805304E04A04604203E03B03703403102F02C02902702502302101F01D01C01A01901701601501401201101000F00E00D'),
  real33: pt3Table('CDAC22B73ACFA339A19178948197A47376CF66D6115BA56751A4D048B44A40C3D239B3673373082DD2B428D2682462252061E91CE1B419B18416E15A1461341231131030F50E70DA' +
    '0CE0C20B70AD0A309A09108908207A07306D06706105C05605204D04904504103D03A03603303102E02B02902702402202001F01D01B01A01801701601401301201101000F00E00D'),
  real34: pt3Table('CDAC22B73ACFA339A19178948197A47376CF66D6115BA56751A4D048B44A40C3D239B3673373082DD2B428D2682462252061E91CE1B419B18416E15A1461341231121030F50E70DA' +
    '0CE0C20B70AD0A309A09108908207A07306D06706105C05605204D04904504103D03A03603303102E02B02902702402202001F01D01B01A01801701601401301201101000F00E00D'),
};
// the volume tables: a sample's amplitude (0-15) at a channel volume (0-15)
const PT3_VOL33 = '00000000000000000000000011111111000000111112222200001111222233330000111222333444000111223334445500011223334455660011223344556677' +
  '00112233455667780011233455667889001223445667889A00123345667899AB0012344567889ABC001234567789ABCD00123456789ABCDE0123456789ABCDEF';
const PT3_VOL35 = '00000000000000000000000011111111000011111111222200011111222223330011112222333344001112223334445500112223344455660011223344556677' +
  '01122334455667780112234455677889011233455677899A0112344567789AAB012234566789AABC01233456789AABCD01234567789ABCDE0123456789ABCDEF';
const pt3Vol = (s) => Uint8Array.from(s, (c) => parseInt(c, 16));

export const isPt3 = (b) => {
  const d = b instanceof Uint8Array ? b : new Uint8Array(b);
  const id = d.length > 202 ? String.fromCharCode(...d.subarray(0, 17)) : '';
  return id.startsWith('ProTracker 3.') || id === 'Vortex Tracker II';
};

// The module's header: names, version, note table, speed, positions (each pattern * 3), loop.
export function readPt3File(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (!isPt3(d)) throw new Error('not a Pro Tracker 3 module');
  const u16 = (o) => d[o] | d[o + 1] << 8;
  const text = (o, n) => String.fromCharCode(...d.subarray(o, o + n)).replace(/\0.*$/s, '').trim();
  const version = d[13] >= 0x30 && d[13] <= 0x39 ? d[13] - 0x30 : 6, positions = [];
  for (let i = 201; i < d.length && d[i] !== 0xFF && positions.length < 255; i++) positions.push(d[i]);
  if (!positions.length) throw new Error('the PT3 module has no positions');
  const t = d[99];
  const table = t === 1 ? PT3_TABLES.st : t === 2 ? (version <= 3 ? PT3_TABLES.asm33 : PT3_TABLES.asm34)
    : t === 3 ? (version <= 3 ? PT3_TABLES.real33 : PT3_TABLES.real34) : version <= 3 ? PT3_TABLES.pt33 : PT3_TABLES.pt34;
  return { data: d, version, name: text(0x1E, 32), author: text(0x42, 32), tableId: t, table, vol: pt3Vol(version <= 4 ? PT3_VOL33 : PT3_VOL35),
    delay: d[100] || 1, loop: d[102] < positions.length ? d[102] : 0, patterns: u16(103),
    samples: Array.from({ length: 32 }, (_, i) => u16(105 + 2 * i)), ornaments: Array.from({ length: 16 }, (_, i) => u16(169 + 2 * i)),
    positions, turboSound: d[98] !== 0x20 };
}

// Play the module frame by frame (Sergey Bulba's PT3 player, as in Vortex
// Tracker II) and record the registers: until it comes back to its loop
// position, or for options.seconds.
export function runPt3(m, options = {}) {
  const d = m.data, rd = (a) => d[a & 0xFFFF] || 0, w16 = (a) => rd(a) | rd(a + 1) << 8, s16 = (a) => w16(a) << 16 >> 16;
  const s8 = (x) => x << 24 >> 24, hz = 50, clock = 1773400;
  const limit = Math.round((options.seconds || options.maxSeconds || 600) * hz);
  const note = (j) => m.table[Math.max(0, Math.min(95, j))];
  const g = { delay: m.delay, count: 1, noiseBase: 0, addToNoise: 0, envBase: 0, envSlide: 0, envSlideAdd: 0, envDelay: 0, curEnvDelay: 0, pos: 0, shape: 0, shapeWrite: false };
  const ch = [0, 1, 2].map((c) => ({ addr: w16(m.patterns + (m.positions[0] + c) * 2), orn: 0, ornLoop: 0, ornLen: 0, ornPos: 0, smp: 0, smpLoop: 0, smpLen: 0,
    smpPos: 0, volume: 15, skip: 1, skipCount: 1, note: 0, slideTo: 0, amp: 0, envOn: false, on: false, gliss: false, ampSlide: 0, noiseSlide: 0,
    envSlide: 0, slideCount: 0, onOff: 0, onOffDelay: 0, offOnDelay: 0, slideDelay: 0, toneSlide: 0, acc: 0, slideStep: 0, delta: 0, tone: 0 }));
  const setOrn = (c, k) => { const p = m.ornaments[k & 15]; c.ornLoop = rd(p); c.ornLen = rd(p + 1); c.orn = p + 2; c.ornPos = 0; };
  const setSmp = (c, k) => { const p = m.samples[k & 31]; c.smpLoop = rd(p); c.smpLen = rd(p + 1); c.smp = p + 2; };
  for (const c of ch) { setOrn(c, 0); setSmp(c, 1); }
  const reset = (c) => Object.assign(c, { smpPos: 0, ampSlide: 0, noiseSlide: 0, envSlide: 0, ornPos: 0, slideCount: 0, toneSlide: 0, acc: 0, onOff: 0 });
  const setEnv = (c, shape, a) => { g.shape = shape; g.shapeWrite = true; g.envBase = rd(a) << 8 | rd(a + 1); g.envSlide = 0; g.curEnvDelay = 0; };
  let keys = 0;
  const interpret = (c, k) => {
    const prNote = c.note, prSliding = c.toneSlide, flags = [];
    for (let quit = false, guard = 0; !quit && guard < 512; guard++) {
      const op = rd(c.addr);
      if (op >= 0xF0) { setOrn(c, op - 0xF0); setSmp(c, rd(++c.addr) >> 1); c.envOn = false; }
      else if (op >= 0xD1) setSmp(c, op - 0xD0);
      else if (op === 0xD0) quit = true;
      else if (op >= 0xC1) c.volume = op - 0xC0;
      else if (op === 0xC0) { reset(c); c.on = false; quit = true; }
      else if (op >= 0xB2) { c.envOn = true; setEnv(c, op - 0xB1, c.addr + 1); c.addr += 2; c.ornPos = 0; }
      else if (op === 0xB1) c.skip = rd(++c.addr);
      else if (op === 0xB0) { c.envOn = false; c.ornPos = 0; }
      else if (op >= 0x50) { c.note = op - 0x50; reset(c); c.on = true; quit = true; keys |= 1 << k; }
      else if (op >= 0x40) setOrn(c, op - 0x40);
      else if (op >= 0x20) g.noiseBase = op - 0x20;
      else if (op >= 0x11) { setEnv(c, op - 0x10, c.addr + 1); c.addr += 2; c.envOn = true; setSmp(c, rd(++c.addr) >> 1); c.ornPos = 0; }
      else if (op === 0x10) { c.envOn = false; setSmp(c, rd(++c.addr) >> 1); c.ornPos = 0; }
      else if ([1, 2, 3, 4, 5, 8, 9].includes(op)) flags.push(op);
      c.addr++;
    }
    for (const f of flags.reverse()) {                // their arguments follow the row, the last flag's first
      if (f === 1) {                                  // glissando: delay, step
        c.slideDelay = rd(c.addr++); c.slideCount = c.slideDelay; c.slideStep = s16(c.addr); c.addr += 2;
        c.gliss = true; c.onOff = 0;
        if (c.slideCount === 0 && m.version >= 7) c.slideCount++;
      } else if (f === 2) {                           // portamento to the note: delay, (limit), step
        c.gliss = false; c.onOff = 0;
        c.slideDelay = rd(c.addr++); c.slideCount = c.slideDelay; c.slideStep = Math.abs(s16(c.addr + 2)); c.addr += 4;
        c.delta = note(c.note) - note(prNote); c.slideTo = c.note; c.note = prNote;
        if (m.version >= 6) c.toneSlide = prSliding;
        if (c.delta - c.toneSlide < 0) c.slideStep = -c.slideStep;
      } else if (f === 3) c.smpPos = rd(c.addr++);
      else if (f === 4) c.ornPos = rd(c.addr++);
      else if (f === 5) { c.onOffDelay = rd(c.addr++); c.offOnDelay = rd(c.addr++); c.onOff = c.onOffDelay; c.slideCount = 0; c.toneSlide = 0; }
      else if (f === 8) { g.envDelay = s8(rd(c.addr++)); g.curEnvDelay = g.envDelay; g.envSlideAdd = s16(c.addr); c.addr += 2; }
      else if (f === 9) g.delay = rd(c.addr++);
    }
    c.skipCount = c.skip;
  };
  let mixer = 0, addToEnv = 0;
  const change = (c) => {
    if (c.on) {
      const s = c.smp + 4 * c.smpPos, b0 = rd(s), b1 = rd(s + 1);
      c.tone = (w16(s + 2) + c.acc) & 0xFFFF;
      if (b1 & 0x40) c.acc = c.tone << 16 >> 16;
      const j = c.note + s8(rd(c.orn + c.ornPos));
      c.tone = (c.tone + c.toneSlide + note(j < 0 ? 0 : j)) & 0xFFF;
      if (c.slideCount > 0 && --c.slideCount === 0) {
        c.toneSlide = (c.toneSlide + c.slideStep) << 16 >> 16; c.slideCount = c.slideDelay;
        if (!c.gliss && ((c.slideStep < 0 && c.toneSlide <= c.delta) || (c.slideStep >= 0 && c.toneSlide >= c.delta))) {
          c.note = c.slideTo; c.slideCount = 0; c.toneSlide = 0;
        }
      }
      if (b0 & 0x80) c.ampSlide = b0 & 0x40 ? Math.min(15, c.ampSlide + 1) : Math.max(-15, c.ampSlide - 1);
      c.amp = m.vol[c.volume * 16 + Math.max(0, Math.min(15, (b1 & 15) + c.ampSlide))];
      if (!(b0 & 1) && c.envOn) c.amp |= 16;
      if (b1 & 0x80) {
        const e = s8((b0 & 0x20 ? ((b0 >> 1) | 0xF0) : (b0 >> 1) & 15) + c.envSlide);
        if (b1 & 0x20) c.envSlide = e;
        addToEnv += e;
      } else {
        g.addToNoise = ((b0 >> 1) + c.noiseSlide) & 0xFF;
        if (b1 & 0x20) c.noiseSlide = g.addToNoise;
      }
      mixer |= (b1 >> 1) & 0x48;
      if (++c.smpPos >= c.smpLen) c.smpPos = c.smpLoop;
      if (++c.ornPos >= c.ornLen) c.ornPos = c.ornLoop;
    } else c.amp = 0;
    mixer >>= 1;
    if (c.onOff > 0 && --c.onOff === 0) { c.on = !c.on; c.onOff = c.on ? c.onOffDelay : c.offOnDelay; }
  };
  const regs = [], env = [], keyed = [], posStart = [0];
  let loop = -1;
  for (let t = 0; t < limit; t++) {
    g.shapeWrite = false; keys = 0;
    let wrapped = false;
    g.count = (g.count - 1) & 0xFF;
    if (g.count === 0) {
      const a = ch[0];
      a.skipCount = s8(a.skipCount - 1);
      if (a.skipCount === 0) {
        if (rd(a.addr) === 0) {
          if (++g.pos >= m.positions.length) { g.pos = m.loop; wrapped = true; }
          if (wrapped && !options.seconds) { loop = posStart[m.loop]; break; }
          if (posStart[g.pos] === undefined) posStart[g.pos] = t;
          ch.forEach((c, k) => { c.addr = w16(m.patterns + (m.positions[g.pos] + k) * 2); });
          g.noiseBase = 0;
        }
        interpret(a, 0);
      }
      for (let k = 1; k < 3; k++) { const c = ch[k]; c.skipCount = s8(c.skipCount - 1); if (c.skipCount === 0) interpret(c, k); }
      g.count = g.delay;
    }
    mixer = 0; addToEnv = 0;
    ch.forEach(change);
    const e = (g.envBase + addToEnv + g.envSlide) & 0xFFFF;
    regs.push(Uint8Array.of(ch[0].tone & 0xFF, ch[0].tone >> 8, ch[1].tone & 0xFF, ch[1].tone >> 8, ch[2].tone & 0xFF, ch[2].tone >> 8,
      (g.noiseBase + g.addToNoise) & 31, mixer, ch[0].amp, ch[1].amp, ch[2].amp, e & 0xFF, e >> 8, g.shape));
    env.push(g.shapeWrite ? 1 : 0); keyed.push(keys);
    if (g.curEnvDelay > 0 && --g.curEnvDelay === 0) { g.curEnvDelay = g.envDelay; g.envSlide = (g.envSlide + g.envSlideAdd) & 0xFFFF; }
  }
  return { hz, clock, regs, env: Uint8Array.from(env), keys: Uint8Array.from(keyed), loop, end: regs.length, lost: [] };
}

// A PT3 module as a song. options: seconds, maxSeconds, exact.
export function readPt3(buf, options = {}) {
  const m = readPt3File(buf), rec = runPt3(m, options);
  if (m.turboSound) rec.lost.push('This is a Turbo Sound module (two chips): only the first chip\'s part is played.');
  const tables = ['Pro Tracker', 'Sound Tracker', 'ASM', 'real'];
  return aySong(rec, { name: m.name, auth: m.author, desc: 'ZX Spectrum, Pro Tracker 3',
    what: `A Pro Tracker 3.${m.version} module (${tables[m.tableId] || tables[3]} note table, ZX Spectrum), played by a PT3 player` }, options);
}
