// SPDX-License-Identifier: GPL-3.0-only
// VGM logs (.vgm, .vgz): Sega Mega Drive / Genesis music, the YM2612 FM
// chip and the SN76489 square-wave chip, turned into a song.
//
// A VGM file is already what a game wrote to its sound chips, with the
// times, so nothing is emulated: the log is read, the chips' registers are
// read as they stand each tick (the log's own rate, 60 a second unless it
// says otherwise), and that becomes a song the way a SID tune does
// (sid.js): each chip channel a song channel, a key-on strikes a note at the
// nearest pitch, pitch changes while it sounds are bends, and each distinct
// sound an instrument, with what changes during a note as patches of it.
//
// The YM2612 has the synth's own shape: 4 operators and the same 8
// algorithms, so its registers map to an instrument field by field:
//   - MUL -> ratio (x2, 0 is a half), DT1 -> detune, TL (0.75 dB a step)
//     -> level, feedback 1-7 -> 255 * 2^(fb - 7) on operator 1;
//   - the envelope rates -> times from the chip's envelope clock, with key
//     scaling for the note's octave; D1R and D2R -> decay and
//     sustain_decay, SL (3 dB a step) -> sustain;
//   - the LFO (vibrato FMS, tremolo AMS) -> LFO 1 on pitch, LFO 2 on volume;
//   - L/R output -> the channel's position.
// The SN76489's three squares are pulses of even width, its noise white noise
// or (periodic) a thin pulse 16 times lower. Samples played through the DAC
// (channel 6) are rendered to PCM, equal ones shared, on a channel of their
// own; FM channel 6 is quiet while the DAC has it.
// Not carried over: SSG-EG envelopes, channel 3's separate operator
// frequencies, LFO tremolo per operator (it moves the whole voice).
// The other FM chips (YM2151, YM2413, YM3812, YM3526, Y8950, YMF262) are
// read by fm.js, the AY-3-8910 / YM2149 (command 0xA0: MSX, Spectrum, CPC) by
// ay.js; every chip in a log shares the 16 channels.

import { CH, INSTRUMENT_SIZE, msEnv, setField } from './format.js';
import { WAVE_SAMPLE, setU32 } from './waves.js';
import { bestEffort } from './song.js';
import { OP_SAMPLE_NEAREST } from './mod.js';
import { sidTiming } from './sid.js';
import { gunzip, isGzip } from '../lib/deflate.mjs';
import { FM_CHIP_NAMES, fmChannels, fmClocks, fmIsWrite, fmRecorder } from './fm.js';
import { nesVgm, nesVgmClock } from './nes.js';
import { GB_CLOCK, GB_FRAME, GbApu, gbSong } from './gb.js';
import { ayLost, ayParts, ayRecorder } from './ay.js';

export const VGM_RATE = 44100;
export const VGM_DAC_RATE = 22050;
export const VGM_DAC_GAP_S = 0.02;
export const VGM_PSG_HOLD = 3;                     // ticks a square's new pitch must hold to be a new note                  // no DAC write for this long ends a sample

const vgmU32 = (d, o) => (d[o] | d[o + 1] << 8 | d[o + 2] << 16 | d[o + 3] << 24) >>> 0;

export const isVgm = (b) => {
  const d = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (isGzip(d)) { try { return isVgm(gunzip(d).subarray(0, 64)); } catch { return false; } }
  return d.length >= 0x40 && d[0] === 0x56 && d[1] === 0x67 && d[2] === 0x6D && d[3] === 0x20;
};

// The chips a VGM header can name (offset, name), for saying what is left out.
const VGM_OTHER_CHIPS = [[0x10, 'YM2413', 0x110], [0x30, 'YM2151'], [0x38, 'Sega PCM'], [0x40, 'RF5C68'], [0x44, 'YM2203'],
  [0x48, 'YM2608'], [0x4C, 'YM2610'], [0x50, 'YM3812'], [0x54, 'YM3526'], [0x58, 'Y8950'], [0x5C, 'YMF262'], [0x60, 'YMF278B'],
  [0x64, 'YMF271'], [0x68, 'YMZ280B'], [0x6C, 'RF5C164'], [0x70, 'PWM'], [0x74, 'AY8910'], [0x80, 'Game Boy DMG'], [0x84, 'NES APU'],
  [0x88, 'MultiPCM'], [0x8C, 'uPD7759'], [0x90, 'OKIM6258'], [0x98, 'OKIM6295'], [0x9C, 'K051649'], [0xA0, 'K054539'],
  [0xA4, 'HuC6280'], [0xA8, 'C140'], [0xAC, 'K053260'], [0xB0, 'Pokey'], [0xB4, 'QSound']];

// The header, the GD3 tags and the command data (decompressed).
export function readVgmFile(buf) {
  let d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (isGzip(d)) d = gunzip(d);
  if (!isVgm(d)) throw new Error('not a VGM file');
  const version = vgmU32(d, 8), u = (o) => (o + 4 <= d.length ? vgmU32(d, o) : 0);
  const headerEnd = version >= 0x150 && u(0x34) ? 0x34 + u(0x34) : 0x40;
  const field = (o, since = 0) => (version >= since && o + 4 <= headerEnd ? u(o) & 0x3FFFFFFF : 0);
  const psgClock = field(0x0C), ymClock = version >= 0x110 ? field(0x2C, 0x110) : field(0x10);
  const others = VGM_OTHER_CHIPS.filter(([o, , since = 0x151]) => o !== 0x10 && field(o, since) || (o === 0x10 && version >= 0x110 && field(o))).map((c) => c[1])
    .filter((n) => !FM_CHIP_NAMES.includes(n));                          // fm.js reads these
  const fm = fmClocks(field, version);
  const tags = {};
  const gd3 = u(0x14) ? 0x14 + u(0x14) : 0;
  if (gd3 && gd3 + 12 <= d.length && d[gd3] === 0x47 && d[gd3 + 1] === 0x64 && d[gd3 + 2] === 0x33) {
    const names = ['title', 'titleJ', 'game', 'gameJ', 'system', 'systemJ', 'author', 'authorJ', 'date', 'ripper', 'notes'];
    let o = gd3 + 12, f = 0, s = '';
    const stop = Math.min(d.length, gd3 + 12 + u(gd3 + 8));
    for (; o + 1 < stop && f < names.length; o += 2) {
      const c = d[o] | d[o + 1] << 8;
      if (c) s += String.fromCharCode(c); else { tags[names[f++]] = s.trim(); s = ''; }
    }
  }
  return { data: d, version, headerEnd, psgClock, ymClock, fm, others, total: u(0x18), loopOffset: u(0x1C) ? 0x1C + u(0x1C) : 0,
    loopSamples: u(0x20), rate: version >= 0x101 ? u(0x24) : 0, tags };
}

// The length of the command at o (0: unknown).
function vgmCmdLen(d, o) {
  const c = d[o];
  if (c === 0x67) return 7 + vgmU32(d, o + 3);
  if (c === 0x4F || c === 0x50) return 2;
  if (c >= 0x51 && c <= 0x5F) return 3;
  if (c === 0x61) return 3;
  if (c === 0x62 || c === 0x63 || c === 0x66) return 1;
  if (c >= 0x70 && c <= 0x8F) return 1;
  if (c >= 0x30 && c <= 0x3F) return 2;
  if (c >= 0x40 && c <= 0x4E) return 3;
  if (c >= 0xA0 && c <= 0xBF) return 3;
  if (c >= 0xC0 && c <= 0xDF) return 4;
  if (c >= 0xE0) return 5;
  if (c === 0x90 || c === 0x91 || c === 0x95) return 5;
  if (c === 0x92) return 6;
  if (c === 0x93) return 11;
  if (c === 0x94) return 2;
  return 0;
}

// ---------------------------------------------------------------- reading the log

// The chips' registers tick by tick, the key-ons in each tick, the DAC's
// output, the loop point. options: seconds (a fixed length).
export function runVgm(v, options = {}) {
  const d = v.data, hz = v.rate > 0 && v.rate < 1000 ? v.rate : vgmAyClock(v) ? vgmAyHz(v) : 60, tickLen = VGM_RATE / hz;
  const total = options.seconds ? Math.round(options.seconds * VGM_RATE) : v.total;
  const ym = new Uint8Array(512), keys = new Uint8Array(6), rises = new Uint8Array(6);
  const psg = { tone: [0, 0, 0], att: [15, 15, 15, 15], noise: 0, latch: 0, vol: 0, noiseWrites: 0 };
  const regs = [], gates = [], dacAt = [], dacVal = [], other = {};
  let bank = null, bankPtr = 0, dacOn = false, dacOnAt = [];
  let o = v.headerEnd, time = 0, tick = 0, loopTime = -1, ssg = 0, ymWrites = 0;
  const fm = fmRecorder(v), ay = ayRecorder();
  const snap = () => {
    fm.snap(); ay.snap();
    regs.push({ ym: Uint8Array.from(ym), keys: keys.reduce((m, k, i) => m | (k ? 1 << i : 0), 0), tone: psg.tone.slice(), att: psg.att.slice(), noise: psg.noise, dac: dacOn || dacOnAt.length > 0 });
    gates.push({ rises: Uint8Array.from(rises), noiseWrites: psg.noiseWrites });
    rises.fill(0); psg.noiseWrites = 0; dacOnAt = [];
    tick++;
  };
  const ymWrite = (port, r, val) => {
    ym[port * 256 + r] = val; ymWrites++;
    if (port === 0 && r === 0x28) {
      let ch = val & 3;
      if (ch === 3) return;
      if (val & 4) ch += 3;
      const slots = val >> 4;
      if (slots && !keys[ch]) rises[ch]++;
      keys[ch] = slots;
    } else if (port === 0 && r === 0x2B) { dacOn = (val & 0x80) !== 0; if (dacOn) dacOnAt.push(time); }
    else if (port === 0 && r === 0x2A) { dacAt.push(time); dacVal.push(val); }
    else if (r >= 0x90 && r < 0xA0 && val & 8) ssg++;
  };
  const psgWrite = (b) => {
    if (b & 0x80) { psg.latch = (b >> 5) & 3; psg.vol = (b >> 4) & 1; }
    const ch = psg.latch;
    if (psg.vol) psg.att[ch] = b & 15;
    else if (ch < 3) psg.tone[ch] = b & 0x80 ? (psg.tone[ch] & 0x3F0) | (b & 15) : (psg.tone[ch] & 15) | ((b & 0x3F) << 4);
    else { psg.noise = b & 7; psg.noiseWrites++; }
  };
  const off = vgmPhase(v, tickLen);                  // tick t ends at off + t * tickLen
  const wait = (n) => {
    time += n;
    while (time >= off + tick * tickLen && off + tick * tickLen <= total) snap();
  };
  while (o < d.length && time < total) {
    if (o === v.loopOffset) loopTime = time;
    const c = d[o], len = vgmCmdLen(d, o);
    if (!len || c === 0x66) break;
    if (c === 0x52) ymWrite(0, d[o + 1], d[o + 2]);
    else if (c === 0x53) ymWrite(1, d[o + 1], d[o + 2]);
    else if (c === 0x50) psgWrite(d[o + 1]);
    else if (c === 0x4F) { /* Game Gear stereo */ }
    else if (c === 0x67) { if (d[o + 2] === 0) { bank = d.subarray(o + 7, o + len); } }
    else if (c === 0xE0) bankPtr = vgmU32(d, o + 1);
    else if (c >= 0x80 && c <= 0x8F) { if (bank && bankPtr < bank.length) { dacAt.push(time); dacVal.push(bank[bankPtr++]); } wait(c & 15); }
    else if (c === 0x61) wait(d[o + 1] | d[o + 2] << 8);
    else if (c === 0x62) wait(735);
    else if (c === 0x63) wait(882);
    else if (c >= 0x70 && c <= 0x7F) wait(c - 0x6F);
    else if (c === 0xA0) ay.write(d[o + 1], d[o + 2]);
    else if (fm.write(c, d[o + 1], d[o + 2])) { /* fm.js */ }
    else if (c !== 0x66) { const k = c.toString(16).toUpperCase().padStart(2, '0'); other[k] = (other[k] || 0) + 1; }
    o += len;
  }
  if (o === v.loopOffset && loopTime < 0) loopTime = time;
  while (off + (regs.length - 1) * tickLen < Math.min(total, time)) snap();
  const tickOf = (x) => (x < off ? 0 : Math.floor((x - off) / tickLen) + 1);
  const loop = !options.seconds && v.loopOffset && loopTime >= 0 && loopTime < time ? tickOf(loopTime) : -1;
  return { hz, tickLen, off, tickOf, regs, gates, dacAt, dacVal, loop, end: regs.length, ssg, other, fm, ay, ymWrites, seconds: time / VGM_RATE };
}

// Where in the frame to end each tick: a driver writes its registers in a
// burst once a frame, and the log's frames need not start at 0, so a tick
// ends in the quietest part of the frame, from where the writes fall in it.
export function vgmPhase(v, tickLen) {
  const d = v.data, bins = new Float64Array(64);
  let o = v.headerEnd, time = 0;
  while (o < d.length) {
    const c = d[o], len = vgmCmdLen(d, o);
    if (!len || c === 0x66) break;
    if ((c === 0x52 && d[o + 1] !== 0x2A) || c === 0x53 || c === 0x50 || c === 0xA0 || fmIsWrite(c)) bins[Math.floor((time % tickLen) / tickLen * 64) % 64]++;
    else if (c === 0x61) time += d[o + 1] | d[o + 2] << 8;
    else if (c === 0x62) time += 735;
    else if (c === 0x63) time += 882;
    else if (c >= 0x70 && c <= 0x7F) time += c - 0x6F;
    else if (c >= 0x80 && c <= 0x8F) time += c & 15;
    o += len;
  }
  let best = 0, least = Infinity;
  for (let k = 0; k < 64; k++) {
    let n = 0;
    for (let j = -4; j <= 4; j++) n += bins[(k + j + 64) % 64];
    if (n < least - 1e-9) { least = n; best = k; }
  }
  return (best + 0.5) / 64 * tickLen;
}

// ---------------------------------------------------------------- the song

const YM_SLOT_OP = [0, 2, 1, 3];                     // register order is operators 1, 3, 2, 4
export const YM_CARRIERS = [0x8, 0x8, 0x8, 0x8, 0xA, 0xE, 0xE, 0xF];
const YM_LFO_HZ = [3.98, 5.56, 6.02, 6.37, 6.88, 9.63, 48.1, 72.2];
const YM_FMS_CENTS = [0, 3.4, 6.7, 10, 14, 20, 40, 80];
const YM_AMS_DB = [0, 1.4, 5.9, 11.8];
const YM_DT_CENTS = [0, 3, 6, 9, 0, -3, -6, -9];
const vgmGain = (g) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, g))));

// The YM2612 envelope: it steps every 3 FM samples (clock / 144 / 3) and adds
// (4 + rate % 4) / 8 * 2^(rate / 4 - 11) attenuation steps a step, over 1024 steps (96 dB).
const ymEgInc = (rate) => { const r = Math.max(1, Math.min(63, rate)); return (4 + (r & 3)) / 8 * 2 ** ((r >> 2) - 11); };
const ymFall = (clock, rate) => 0.45 * 1024 / (clock / 432 * ymEgInc(rate)) * 1000;      // to silence, as the synth's decay
const ymRise = (clock, rate) => 16 / ymEgInc(rate) * 4.5 / (clock / 432) * 1000;           // exponential: about 4.5 time constants

// One FM channel as it stands: the instrument's bytes, the pitch, the mix.
function ymSound(ym, ch, clock) {
  const p = ch < 3 ? 0 : 256, c = ch % 3, r = (a) => ym[p + a];
  const fnum = ((r(0xA4 + c) & 7) << 8) | r(0xA0 + c), block = (r(0xA4 + c) >> 3) & 7;
  const hz = fnum * clock / 144 * (1 << block) / 2097152, kc = block * 4 + (fnum >> 9);
  const b = new Uint8Array(INSTRUMENT_SIZE), alg = r(0xB0 + c) & 7, fb = (r(0xB0 + c) >> 3) & 7;
  b[80] = alg; b[82] = 255; b[90] = 255;
  let am = 0, sounding = 0;
  for (let slot = 0; slot < 4; slot++) {
    const o = 20 * YM_SLOT_OP[slot], a = slot * 4 + c;
    const mul = r(0x30 + a) & 15, dt = (r(0x30 + a) >> 4) & 7, tl = r(0x40 + a) & 127;
    const ks = r(0x50 + a) >> 6, ar = r(0x50 + a) & 31, d1r = r(0x60 + a) & 31, d2r = r(0x70 + a) & 31;
    const sl = r(0x80 + a) >> 4, rr = r(0x80 + a) & 15, kso = kc >> (3 - ks);
    am |= r(0x60 + a) >> 7;
    b[o] = 0; b[o + 1] = mul ? mul * 2 : 1; setField(b, o + 2, 'i8', YM_DT_CENTS[dt]);
    b[o + 3] = ar ? vgmGain(10 ** (-0.75 * tl / 20)) : 0;
    if (slot === 0 && fb) b[o + 7] = Math.round(255 * 2 ** (fb - 7));
    const ra = ar ? 2 * ar + kso : 0;
    b[o + 12] = ra >= 62 ? 0 : msEnv(ymRise(clock, ra));
    if (d1r) {
      b[o + 13] = msEnv(ymFall(clock, 2 * d1r + kso));
      b[o + 14] = sl === 15 ? 0 : Math.round(255 * 10 ** (-3 * sl / 20));
      b[o + 8] = d2r ? msEnv(ymFall(clock, 2 * d2r + kso)) : 0;
    } else { b[o + 13] = 0; b[o + 14] = 255; }
    b[o + 15] = msEnv(ymFall(clock, 4 * rr + 2 + kso));
    if ((YM_CARRIERS[alg] >> YM_SLOT_OP[slot]) & 1 && b[o + 3]) sounding++;
  }
  const lfo = ym[0x22];
  if (lfo & 8) {
    const rate = Math.round(Math.min(255, 85 * Math.log10(YM_LFO_HZ[lfo & 7] / 0.05)));
    const fms = r(0xB4 + c) & 7, ams = (r(0xB4 + c) >> 4) & 3;
    if (fms) b.set([1, 1, rate, Math.round(255 * Math.sqrt(YM_FMS_CENTS[fms] / 1200)), 0], 92);
    if (ams && am) b.set([1, 2, rate, Math.round(255 * (1 - 10 ** (-YM_AMS_DB[ams] / 20))), 0], 100);
  }
  const lr = r(0xB4 + c) >> 6;
  return { bytes: b, midi: fnum ? 69 + 12 * Math.log2(hz / 440) : null, x: lr === 2 ? -127 : lr === 1 ? 127 : 0,
    volume: lr === 0 ? 0 : vgmGain(0.5 * Math.max(1, sounding)), special: ch === 2 && (ym[0x27] & 0xC0) !== 0 };
}

// One SN76489 channel (0-2 squares, 3 noise) as it stands.
function psgSound(st, i, clock) {
  const g = st.att[i] >= 15 ? 0 : 10 ** (-2 * st.att[i] / 20);
  if (i < 3) {
    const n = st.tone[i] || 1024;
    return { kind: 0, midi: 69 + 12 * Math.log2(clock / (32 * n) / 440), volume: vgmGain(0.2 * g), on: g > 0 && st.tone[i] > 1 };
  }
  const rate = st.noise & 3, n = rate === 3 ? (st.tone[2] || 1024) : 16 << rate, shift = clock / (32 * n);
  const white = (st.noise & 4) !== 0;
  return { kind: white ? 1 : 2, midi: 69 + 12 * Math.log2((white ? shift : shift / 16) / 440), volume: vgmGain(0.2 * g), on: g > 0 };
}
export const PSG_NAMES = ['Square', 'Noise', 'Periodic noise'];
function psgInstrument(kind) {
  const b = new Uint8Array(INSTRUMENT_SIZE), o = 20;
  b[o] = kind === 1 ? 4 : 3; b[o + 1] = 2; b[o + 3] = 255;
  setField(b, o + 4, 'u16', kind === 0 ? 32768 : kind === 2 ? 61440 : 0);
  b[o + 14] = 255; b[o + 15] = msEnv(2.4);
  b[80] = 7; b[82] = 255;
  return b;
}

// The DAC's output as samples: each run of writes (gaps under VGM_DAC_GAP_S)
// rendered from the start of its first tick, so it starts on time; runs of
// the same values share a sample.
export function vgmDac(rec) {
  const { dacAt, dacVal, tickLen, end, off, tickOf } = rec, hits = [], gap = VGM_DAC_GAP_S * VGM_RATE, step = VGM_RATE / VGM_DAC_RATE;
  for (let i = 0; i < dacAt.length;) {
    let j = i;
    while (j + 1 < dacAt.length && dacAt[j + 1] - dacAt[j] < gap) j++;
    const t = tickOf(dacAt[i]);
    if (t >= end) break;
    const t0 = t ? off + (t - 1) * tickLen : 0, t1 = dacAt[j] + gap / 4, n = Math.max(1, Math.ceil((t1 - t0) / step)), data = new Uint8Array(n);
    let k = i, level = 128, h = 2166136261, prev = -1;
    for (let s = 0; s < n; s++) {
      const stop = t0 + (s + 1) * step;
      let acc = 0, pos = t0 + s * step;
      while (k <= j && dacAt[k] < stop) {
        if (dacAt[k] > pos) { acc += level * (dacAt[k] - pos); pos = dacAt[k]; }
        level = dacVal[k]; k++;
        if (level !== prev) { h = Math.imul(h ^ level, 16777619); prev = level; }
      }
      data[s] = Math.max(-128, Math.min(127, Math.round((acc + level * (stop - pos)) / step) - 128)) & 0xFF;
    }
    hits.push({ tick: t, pcm: data, key: `${h >>> 0}:${j - i}` });
    i = j + 1;
  }
  return { hits };
}

// The recording (runVgm) as a song: best effort, or exact with options.exact.
export function vgmSong(v, rec, options = {}) {
  const { regs, gates, hz, loop } = rec, last = rec.end;
  const { tpb, bpm } = sidTiming(hz), t = v.tags;
  const song = { name: t.title || t.game || '', auth: t.author || '', licn: '', date: t.date || '',
    desc: [t.game && t.title ? t.game : '', t.system, t.ripper ? 'VGM by ' + t.ripper : ''].filter(Boolean).join(', '),
    bpm, tpb, channels: 10, voices: Array.from({ length: 16 }, (_, i) => i), instruments: [], waves: [], patterns: [], order: [],
    loop: -1, notes: [], ticksPerRow: 1, rowsPerBeat: 4 };
  const instKey = new Map(), count = { special: 0 };
  const instrument = (bytes, name) => {
    const key = bytes.join(',');
    if (!instKey.has(key)) { instKey.set(key, song.instruments.length); song.instruments.push({ name, bytes }); }
    return instKey.get(key);
  };
  const flat = [];
  const channel = (sound, keyed) => {
    const events = new Map();
    const add = (t, op, ...args) => { if (!events.has(t)) events.set(t, []); events.get(t).push({ op, args: Uint8Array.from(args) }); };
    let inst = -1, eff = null, note = -1, bend = 0, held = false, vol = -1, x = 0, prevMidi = null;
    for (let tk = 0; tk < last; tk++) {
      const s = sound(tk), { strike, on } = keyed(tk, s, held, prevMidi);
      if (s.volume !== vol) { add(tk, CH.VOLUME, s.volume); vol = s.volume; }
      if (s.x !== undefined && s.x !== x) { add(tk, CH.POSITION, s.x & 0xFF, 0); x = s.x; }
      if (strike) {
        if (held) add(tk, CH.OFF);
        const k = instrument(s.bytes, s.name);
        if (k !== inst) { add(tk, CH.INSTRUMENT, k); inst = k; eff = Uint8Array.from(song.instruments[k].bytes); }
        if (s.special) count.special++;
      } else if (held && !on) { add(tk, CH.OFF); held = false; }
      if (eff && !strike) for (let i = 0; i < INSTRUMENT_SIZE; i++) if (eff[i] !== s.bytes[i]) { add(tk, CH.PATCH, i, s.bytes[i]); eff[i] = s.bytes[i]; }
      if (s.midi !== null) {
        if (strike) { note = Math.max(0, Math.min(127, Math.round(s.midi))); add(tk, CH.NOTE, note); held = true; bend = 0; }
        if (note >= 0 && held) {
          const c = Math.max(-32768, Math.min(32767, Math.round((s.midi - note) * 100)));
          if (c !== bend) { add(tk, CH.BEND, c & 0xFF, (c >> 8) & 0xFF); bend = c; }
        }
      }
      prevMidi = on ? s.midi : null;
    }
    flat.push({ events, loopTick: loop, endTick: last });
  };
  const ymClock = v.ymClock || 7670453, psgClock = v.psgClock || 3579545, parts = [];
  // before VGM 1.10 the clock at 0x10 is any FM chip's: the YM2612 only if written
  const hasYm = !!v.ymClock && (v.version >= 0x110 || rec.ymWrites > 0), hasPsg = !!v.psgClock;
  if (hasYm) parts.push('1-6 are the YM2612\'s FM channels');
  for (let ch = 0; hasYm && ch < 6; ch++) {
    channel((tk) => {
      const s = ymSound(regs[tk].ym, ch, ymClock);
      if (ch === 5 && regs[tk].dac) s.volume = 0;
      s.name = `FM ${ch + 1} (algorithm ${s.bytes[80]})`;
      return s;
    }, (tk) => ({ strike: gates[tk].rises[ch] > 0, on: (regs[tk].keys >> ch & 1) === 1 }));
  }
  if (hasPsg) parts.push(`${flat.length + 1}-${flat.length + 3} the SN76489's squares, ${flat.length + 4} its noise`);
  for (let i = 0; hasPsg && i < 4; i++) {
    channel((tk) => {
      const s = psgSound(regs[tk], i, psgClock);
      s.bytes = psgInstrument(s.kind); s.name = PSG_NAMES[s.kind];
      return s;
    }, (tk, s, held, prevMidi) => {
      const kindChanged = i === 3 && gates[tk].noiseWrites > 0;
      // a jump in pitch is a new note when it holds (VGM_PSG_HOLD ticks); quicker steps are an arpeggio or a trill, bends
      let jump = i < 3 && prevMidi !== null && Math.abs(s.midi - prevMidi) >= 0.6;
      for (let j = 1; jump && j < VGM_PSG_HOLD && tk + j < last; j++) {
        const n = psgSound(regs[tk + j], i, psgClock);
        jump = n.on && Math.abs(n.midi - s.midi) < 0.6;
      }
      return { strike: s.on && (!held || jump || kindChanged), on: s.on };
    });
  }
  const ay = rec.ay.writes ? ayParts({ clock: vgmAyClock(v), regs: rec.ay.regs, env: rec.ay.env, keys: null, end: last }) : null;
  const ayName = VGM_AY_TYPES[v.data[0x78]] || 'AY-3-8910';
  if (ay) parts.push(`${flat.length + 1}-${flat.length + 3} the ${ayName}'s squares A, B and C, ${flat.length + 4} its noise`);
  for (const p of ay ? ay.parts : []) channel(p.sound, p.keyed);
  const digi = vgmDac(rec);
  const fm = fmChannels(rec, channel, 16 - flat.length - (digi.hits.length ? 1 : 0), flat.length + 1);
  if (digi.hits.length) {
    const events = new Map(), keyOf = new Map();
    events.set(0, [{ op: CH.VOLUME, args: Uint8Array.of(vgmGain(0.8)) }]);
    let inst = -1;
    for (const h of digi.hits) {
      if (!keyOf.has(h.key)) {
        keyOf.set(h.key, song.instruments.length);
        const w = song.waves.push({ kind: 'sample', name: `DAC ${keyOf.size}`, frames: h.pcm.length, loopStart: 0, loopLength: 0,
          rate: VGM_DAC_RATE, root: 60, format: 1, data: h.pcm }) - 1;
        const b = new Uint8Array(INSTRUMENT_SIZE), o = 60;
        b[o] = WAVE_SAMPLE; b[o + 1] = 2; b[o + 3] = 255; b[o + 6] = OP_SAMPLE_NEAREST; b[o + 14] = 255; b[o + 15] = 32;
        setU32(b, o + 16, w); b[80] = 7; b[82] = 255;
        song.instruments.push({ name: `DAC ${keyOf.size}`, bytes: b });
      }
      const k = keyOf.get(h.key), cmds = events.get(h.tick) || [];
      if (k !== inst) { cmds.push({ op: CH.INSTRUMENT, args: Uint8Array.of(k) }); inst = k; }
      cmds.push({ op: CH.NOTE, args: Uint8Array.of(60) });
      events.set(h.tick, cmds);
    }
    flat.push({ events, loopTick: loop, endTick: last });
    parts.push(`${flat.length} the DAC: ${digi.hits.length} samples, ${new Set(digi.hits.map((h) => h.key)).size} different`);
  }
  song.channels = Math.max(1, flat.length);
  const out = bestEffort(song, flat, !!options.exact);
  const sec = (n) => `${(n / hz).toFixed(1)} s`;
  const chips = [hasYm && 'YM2612', hasPsg && 'SN76489', ay && ayName, ...fm.names].filter(Boolean).join(', ');
  out.notes.unshift(`A VGM log (${t.system || (hasYm ? 'Sega Mega Drive / Genesis' : chips)}${t.game ? ', ' + t.game : ''}), read at ${hz} ticks a second.`,
    loop >= 0 ? `It loops from ${sec(loop)}, ${sec(last - loop)} long.` : `It plays ${sec(last)} without a loop.`);
  if (parts.length) out.notes.push(`Channels ${parts.join(', ')}.`);
  out.notes.push(...fm.notes);
  out.lost = ['The song is rebuilt from what the game wrote to its sound chips: its notes, instruments and patterns are worked out ' +
    'from the chips\' registers, not read from the game\'s music data, so the patterns are not laid out as the composer wrote them.'];
  if (rec.ssg) out.lost.push(`SSG-EG envelopes are not carried over (${rec.ssg} settings): those sounds keep a plain envelope.`);
  if (count.special) out.lost.push(`Channel 3's separate operator frequencies are not carried over (${count.special} notes).`);
  out.lost.push(...fm.lost);
  if (ay) out.lost.push(...ayLost(ay.stats));
  if (rec.ay.second) out.lost.push(`The second AY chip's writes are left out (${rec.ay.second}).`);
  const others = v.others.filter((x) => !(ay && x === 'AY8910'));
  if (others.length) out.lost.push(`Not carried over: the ${others.join(', ')} in this log.`);
  const unknown = Object.keys(rec.other);
  if (unknown.length) out.lost.push(`Writes to other chips are left out (commands ${unknown.join(', ')}).`);
  return out;
}

// A VGM log as a song. options: seconds, exact.
export function readVgm(buf, options = {}) {
  const v = readVgmFile(buf);
  const noneElse = !v.ymClock && !v.psgClock && !Object.values(v.fm).some(Boolean) && !vgmAyClock(v);
  if (nesVgmClock(v) && noneElse) return nesVgm(v, vgmCmdLen, options);   // the NES APU: nes.js
  if (vgmDmgClock(v) && noneElse) return readVgmDmg(v, options);          // the Game Boy: gb.js
  if (noneElse)
    throw new Error(`this VGM log has none of the chips read here (YM2612, SN76489, ${FM_CHIP_NAMES.join(', ')}, AY-3-8910 / YM2149, NES APU, Game Boy DMG)${v.others.length ? ` (it has the ${v.others.join(', ')})` : ''}`);
  return vgmSong(v, runVgm(v, options), options);
}

// ---------------------------------------------------------------- the Game Boy (gb.js)

// The Game Boy's sound chip in a log (command 0xB3 aa dd: $FF10 + aa = dd;
// its clock at 0x80, from version 1.61): the writes replayed on gb.js's APU
// and read once a frame, in the quiet part of it, and the song made by the
// same code as a GBS file's.
export const vgmDmgClock = (v) => (v.version >= 0x161 && v.headerEnd >= 0x84 ? vgmU32(v.data, 0x80) & 0x3FFFFFFF : 0);
export function readVgmDmg(v, options = {}) {
  const d = v.data, hz = GB_CLOCK / GB_FRAME, tickLen = VGM_RATE / hz, cyc = (x) => x * GB_CLOCK / VGM_RATE;
  const total = options.seconds ? Math.round(options.seconds * VGM_RATE) : v.total;
  const walk = (write, wait) => {
    for (let o = v.headerEnd, n = 0; o < d.length; o += n) {
      const c = d[o];
      n = vgmCmdLen(d, o);
      if (!n || c === 0x66 || write(o, c) === false) break;
      wait(c === 0x61 ? d[o + 1] | d[o + 2] << 8 : c === 0x62 ? 735 : c === 0x63 ? 882 : c >= 0x70 && c <= 0x7F ? c - 0x6F : c >= 0x80 && c <= 0x8F ? c & 15 : 0);
    }
  };
  const bins = new Float64Array(64);
  let time = 0;
  walk((o, c) => { if (c === 0xB3) bins[Math.floor((time % tickLen) / tickLen * 64) % 64]++; }, (n) => { time += n; });
  let best = 0, least = Infinity;
  for (let k = 0; k < 64; k++) {
    let n = 0;
    for (let j = -4; j <= 4; j++) n += bins[(k + j + 64) % 64];
    if (n < least - 1e-9) { least = n; best = k; }
  }
  const off = (best + 0.5) / 64 * tickLen, apu = new GbApu(), snaps = [];
  let loopTime = -1, second = 0;
  apu.write(0x16, 0x80, 0); apu.write(0x14, 0x77, 0); apu.write(0x15, 0xFF, 0);
  time = 0;
  walk((o, c) => {
    if (o === v.loopOffset) loopTime = time;
    if (time >= total) return false;
    if (c === 0xB3) { if (d[o + 1] & 0x80) second++; else if (d[o + 1] < 0x30) apu.write(d[o + 1], d[o + 2], cyc(time)); }
  }, (n) => {
    time += n;
    for (let at = off + snaps.length * tickLen; at <= time && at <= total; at = off + snaps.length * tickLen) { apu.advance(cyc(at)); snaps.push(apu.snap()); }
  });
  const loopTick = !options.seconds && v.loopOffset && loopTime >= 0 && loopTime < time ? (loopTime < off ? 0 : Math.floor((loopTime - off) / tickLen) + 1) : -1;
  const t = v.tags, sec = (n) => `${(n / hz).toFixed(1)} s`;
  const out = gbSong({ name: t.title || t.game || '', auth: t.author || '', date: t.date || '',
    desc: [t.game && t.title ? t.game : '', t.system, t.ripper ? 'VGM by ' + t.ripper : ''].filter(Boolean).join(', ') },
  { hz, snaps, loopTick: Math.min(loopTick, snaps.length - 1), last: snaps.length, zombie: apu.zombie, waveWrites: apu.waveWrites }, options);
  out.notes.unshift(`A VGM log (${t.system || 'Game Boy'}${t.game ? ', ' + t.game : ''}), read once a Game Boy frame, ${hz.toFixed(2)} ticks a second.`,
    loopTick >= 0 ? `It loops from ${sec(loopTick)}, ${sec(snaps.length - loopTick)} long.` : `It plays ${sec(snaps.length)} without a loop.`);
  const others = v.others.filter((x) => x !== 'Game Boy DMG');
  if (second) out.lost.push(`The second Game Boy's writes are left out (${second}).`);
  if (others.length) out.lost.push(`Not carried over: the ${others.join(', ')} in this log.`);
  return out;
}

// ---------------------------------------------------------------- the AY-3-8910 / YM2149 (ay.js)

// The AY's clock (header 0x74; halved for a YM2149 whose clock divider pin is low, flags 0x79 bit 4).
export function vgmAyClock(v) {
  const d = v.data;
  if (v.version < 0x151 || v.headerEnd < 0x7A) return 0;
  const clock = vgmU32(d, 0x74) & 0x3FFFFFFF;
  return d[0x78] >= 0x10 && d[0x79] & 0x10 ? clock / 2 : clock;
}
export const VGM_AY_TYPES = { 0: 'AY-3-8910', 1: 'AY-3-8912', 2: 'AY-3-8913', 3: 'AY8930', 0x10: 'YM2149', 0x11: 'YM3439', 0x12: 'YMZ284', 0x13: 'YMZ294' };

// A log with the AY and no rate of its own: 50 or 60 ticks a second,
// whichever the AY's writes keep to (the Spectrum and the CPC run at 50, the MSX at 60).
export function vgmAyHz(v) {
  const d = v.data, at = [];
  for (let o = v.headerEnd, time = 0; o < d.length;) {
    const c = d[o], len = vgmCmdLen(d, o);
    if (!len || c === 0x66) break;
    if (c === 0xA0) at.push(time);
    else if (c === 0x61) time += d[o + 1] | d[o + 2] << 8;
    else if (c === 0x62) time += 735;
    else if (c === 0x63) time += 882;
    else if (c >= 0x70 && c <= 0x7F) time += c - 0x6F;
    else if (c >= 0x80 && c <= 0x8F) time += c & 15;
    o += len;
  }
  let best = 60, most = -1;
  for (const hz of [50, 60]) {
    const tickLen = VGM_RATE / hz, bins = new Float64Array(64);
    for (const t of at) bins[Math.floor((t % tickLen) / tickLen * 64) % 64]++;
    for (let k = 0; k < 64; k++) {
      let n = 0;
      for (let j = -4; j <= 4; j++) n += bins[(k + j + 64) % 64];
      if (n > most + 1e-9) { most = n; best = hz; }
    }
  }
  return best;
}
