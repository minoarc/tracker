// SPDX-License-Identifier: GPL-3.0-only
// The other FM chips of VGM logs, read like the YM2612 (vgm.js): each tick
// the chip's registers as they stand, each chip channel a song channel, a
// key-on a note at the nearest pitch, each sound an instrument.
//
//   - YM2151 (OPM: arcade boards, the X68000) has the YM2612's shape, 4
//     operators in the same 8 connections (its M1, M2, C1, C2 are operators
//     1, 3, 2, 4, as the YM2612's register order), so it maps field by field
//     the same way: MUL -> ratio, DT2 folded into the ratio with what is left
//     as detune, DT1 -> detune, TL -> level, the envelope from the chip's
//     rates (its envelope clock is clock / 192) with key scaling, the LFO
//     (its waveform, PMD with PMS, AMD with AMS) -> LFO 1 on pitch, LFO 2 on
//     volume, L/R -> position. KC and KF give the pitch (KC 4A is 440 Hz at
//     3.58 MHz). The noise on channel 8's last operator is the noise wave.
//   - YM3812 (OPL2), YM3526 (OPL), Y8950 (MSX-AUDIO) and YMF262 (OPL3): each
//     channel's registers are laid out as a WOPL bank entry and made an
//     instrument by the General MIDI bank's own mapping (wopl.js): 2-op FM
//     and additive, OPL3's 4-op connections, wave select (on the OPL2 only
//     when its WSE bit is set, none on the OPL and Y8950), the deep vibrato
//     and tremolo bits. OPL3's outputs A and B are left and right.
//   - YM2413 (OPLL: the Master System's FM unit, MSX-MUSIC): 2-op FM with
//     15 instruments in ROM and one of the game's own; a channel's
//     instrument number picks the patch, its volume the carrier's level
//     (3 dB a step), and the patch is read as OPL registers (its half-sine
//     bits as wave 1) into the same mapping. Key-off releases at the patch's
//     rate, at rate 7 for a decaying tone, at 5 with the sustain bit, as the
//     chip does.
//   - Rhythm mode (OPL family and OPLL): the bass drum (channel 7's two
//     operators) and the snare, tom, cymbal and hi-hat (one operator each
//     of channels 8 and 9) become five channels of their own, the noisy ones
//     on the noise wave a few octaves up.
// Every chip in a log shares the console's 16 channels: when its channels
// do not fit, their notes are packed onto those left, a new note taking a
// free channel (the one the chip channel used last, or the one quiet the
// longest), or else the one whose note has sounded the longest.
// Not carried over: key scale level, the OPM's noise frequency, the Y8950's
// ADPCM samples, CSM mode, a second chip of the same kind.

import { INSTRUMENT_SIZE, msEnv, setField } from './format.js';
import { oplInstrument, oplOperator } from './wopl.js';

// The chips: VGM command per register port, header clock offset and the version it came in.
export const FM_CHIPS = [
  { id: 'opll', name: 'YM2413', cmds: [0x51], at: 0x10, since: 0, chans: 9 },
  { id: 'opm', name: 'YM2151', cmds: [0x54], at: 0x30, since: 0x110, chans: 8 },
  { id: 'opl2', name: 'YM3812', cmds: [0x5A], at: 0x50, since: 0x151, chans: 9 },
  { id: 'opl', name: 'YM3526', cmds: [0x5B], at: 0x54, since: 0x151, chans: 9 },
  { id: 'y8950', name: 'Y8950', cmds: [0x5C], at: 0x58, since: 0x151, chans: 9 },
  { id: 'opl3', name: 'YMF262', cmds: [0x5E, 0x5F], at: 0x5C, since: 0x151, chans: 18 }];
export const FM_CHIP_NAMES = FM_CHIPS.map((k) => k.name);
export const fmIsWrite = (c) => FM_CHIPS.some((k) => k.cmds.includes(c));

// Each chip's clock from the header (field: offset, since -> value); before
// VGM 1.10 the YM2413's clock at 0x10 served the YM2151 too.
export function fmClocks(field, version) {
  const out = {};
  for (const k of FM_CHIPS) out[k.id] = k.id === 'opm' && version < 0x110 ? field(0x10) : field(k.at, k.since);
  return out;
}

// ---------------------------------------------------------------- reading the log

const FM_DRUMS = ['Bass drum', 'Snare', 'Tom', 'Cymbal', 'Hi-hat'];  // rhythm bits 4 to 0
const fmDrumRises = (k, old, val) => {
  for (let d = 0; d < 5; d++) {
    const bit = 0x10 >> d;
    if (val & 0x20 && val & bit && !(old & 0x20 && old & bit)) k.rises[k.chans + d]++;
  }
};

// The chips' registers each tick: write(command, address, value) takes a
// write (false: not one of these chips), snap() ends a tick.
export function fmRecorder(v) {
  const chips = FM_CHIPS.filter((k) => v.fm && v.fm[k.id]).map((k) => ({ ...k, clock: v.fm[k.id],
    regs: new Uint8Array(k.id === 'opll' ? 64 : k.id === 'opl3' ? 512 : k.id === 'opm' ? 258 : 256),
    keys: new Uint8Array(8), rises: new Uint8Array(k.chans + 5), ticks: [], writes: 0, adpcm: 0 }));
  const byCmd = new Map();
  for (const k of chips) k.cmds.forEach((c, port) => byCmd.set(c, [k, port]));
  return {
    chips,
    write(c, a, val) {
      const hit = byCmd.get(c);
      if (!hit) return false;
      const [k, port] = hit, r = k.regs, at = port * 256 + a;
      k.writes++;
      if (k.id === 'opm') {
        if (a === 0x08) { const ch = val & 7, slots = (val >> 3) & 15; if (slots && !k.keys[ch]) k.rises[ch]++; k.keys[ch] = slots; }
        else if (a === 0x19) r[val & 0x80 ? 257 : 256] = val & 0x7F;    // PMD and AMD share the address
      } else if (k.id === 'opll') {
        if (a >= 64) return true;
        if (a >= 0x20 && a <= 0x28 && val & 0x10 && !(r[a] & 0x10)) k.rises[a - 0x20]++;
        if (a === 0x0E) fmDrumRises(k, r[a], val);
      } else {
        if (a >= 0xB0 && a <= 0xB8 && val & 0x20 && !(r[at] & 0x20)) k.rises[port * 9 + a - 0xB0]++;
        if (at === 0xBD) fmDrumRises(k, r[at], val);
        if (k.id === 'y8950' && a >= 0x07 && a <= 0x12) k.adpcm++;
      }
      r[at] = val;
      return true;
    },
    snap() {
      for (const k of chips) {
        k.ticks.push({ r: Uint8Array.from(k.regs), keys: k.id === 'opm' ? Uint8Array.from(k.keys) : null, x: Uint8Array.from(k.rises) });
        k.rises.fill(0);
      }
    },
  };
}

// ---------------------------------------------------------------- the sounds

const fmGain = (g) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, g))));
const FM_CARRIERS = [0x8, 0x8, 0x8, 0x8, 0xA, 0xE, 0xE, 0xF];
const fmCarrierGain = (b) => {
  let n = 0;
  for (let k = 0; k < 4; k++) if ((FM_CARRIERS[b[80]] >> k) & 1 && b[20 * k + 3]) n++;
  return fmGain(0.5 * Math.max(1, n));
};
const fmPan = (left, right) => (left && !right ? -127 : right && !left ? 127 : 0);

// YM2151: the envelope as the YM2612's (vgm.js), on its own clock.
const FM_SLOT_OP = [0, 2, 1, 3];                       // register order M1, M2, C1, C2 is operators 1, 3, 2, 4
const FM_DT1_CENTS = [0, 3, 6, 9, 0, -3, -6, -9];
const FM_DT2_CENTS = [0, 600, 781, 950];
const FM_PMS_CENTS = [0, 5, 10, 20, 50, 100, 400, 700];   // at PMD 127
const FM_AMS_DB = [0, 23.9, 47.8, 95.6];                   // at AMD 127
const FM_OPM_LFO_WAVE = [2, 3, 1, 4];                      // saw, square, triangle, noise
const fmEgInc = (rate) => { const r = Math.max(1, Math.min(63, rate)); return (4 + (r & 3)) / 8 * 2 ** ((r >> 2) - 11); };
const fmFall = (egHz, rate) => 0.45 * 1024 / (egHz * fmEgInc(rate)) * 1000;
const fmRise = (egHz, rate) => 16 / fmEgInc(rate) * 4.5 / egHz * 1000;

function fmOpmSound(R, ch, clock) {
  const kc = R[0x28 + ch], code = kc & 15, oct = (kc >> 4) & 7, keycode = (kc >> 2) & 31;
  const midi = 61 + 12 * (oct - 4) + 3 * (code >> 2) + Math.min(code & 3, 2) + (R[0x30 + ch] >> 2) / 64 + 12 * Math.log2(clock / 3579545);
  const b = new Uint8Array(INSTRUMENT_SIZE), con = R[0x20 + ch] & 7, fb = (R[0x20 + ch] >> 3) & 7, egHz = clock / 192;
  b[80] = con; b[82] = 255; b[90] = 255;
  let am = 0, sounding = 0;
  for (let slot = 0; slot < 4; slot++) {
    const o = 20 * FM_SLOT_OP[slot], a = slot * 8 + ch;
    const mul = R[0x40 + a] & 15, dt1 = (R[0x40 + a] >> 4) & 7, tl = R[0x60 + a] & 127, ks = R[0x80 + a] >> 6, ar = R[0x80 + a] & 31;
    const d1r = R[0xA0 + a] & 31, dt2 = R[0xC0 + a] >> 6, d2r = R[0xC0 + a] & 31, sl = R[0xE0 + a] >> 4, rr = R[0xE0 + a] & 15;
    const kso = keycode >> (3 - ks), f = (mul || 0.5) * 2 ** (FM_DT2_CENTS[dt2] / 1200), ratio = Math.max(1, Math.min(255, Math.round(2 * f)));
    am |= R[0xA0 + a] >> 7;
    b[o] = 0; b[o + 1] = ratio;
    setField(b, o + 2, 'i8', FM_DT1_CENTS[dt1] + Math.round(1200 * Math.log2(2 * f / ratio)));
    b[o + 3] = ar ? fmGain(10 ** (-0.75 * tl / 20)) : 0;
    if (slot === 0 && fb) b[o + 7] = Math.round(255 * 2 ** (fb - 7));
    const ra = ar ? 2 * ar + kso : 0;
    b[o + 12] = ra >= 62 ? 0 : msEnv(fmRise(egHz, ra));
    if (d1r) {
      b[o + 13] = msEnv(fmFall(egHz, 2 * d1r + kso));
      b[o + 14] = sl === 15 ? 0 : Math.round(255 * 10 ** (-3 * sl / 20));
      b[o + 8] = d2r ? msEnv(fmFall(egHz, 2 * d2r + kso)) : 0;
    } else { b[o + 13] = 0; b[o + 14] = 255; }
    b[o + 15] = msEnv(fmFall(egHz, 4 * rr + 2 + kso));
    if ((FM_CARRIERS[con] >> FM_SLOT_OP[slot]) & 1 && b[o + 3]) sounding++;
  }
  if (ch === 7 && R[0x0F] & 0x80) b[60] = 4;            // the noise replaces C2's sine
  const lfrq = R[0x18], hz = 52.9 * 2 ** ((lfrq >> 4) - 15) * (16 + (lfrq & 15)) / 31 * clock / 3579545;
  const rate = Math.max(0, Math.round(Math.min(255, 85 * Math.log10(hz / 0.05)))), wave = FM_OPM_LFO_WAVE[R[0x1B] & 3];
  const pms = (R[0x38 + ch] >> 4) & 7, ams = R[0x38 + ch] & 3, pmd = R[257], amd = R[256];
  if (pms && pmd) b.set([wave, 1, rate, Math.round(255 * Math.sqrt(Math.min(1, FM_PMS_CENTS[pms] * pmd / 127 / 1200))), 0], 92);
  if (ams && amd && am) b.set([wave, 2, rate, Math.round(255 * (1 - 10 ** (-FM_AMS_DB[ams] * amd / 127 / 20))), 0], 100);
  const lr = R[0x20 + ch] >> 6;                          // bit 6 left, bit 7 right
  return { bytes: b, midi: midi, x: fmPan(lr & 1, lr & 2), volume: lr ? fmGain(0.5 * Math.max(1, sounding)) : 0 };
}

// The OPL family: registers as a WOPL entry, made an instrument by wopl.js.
const FM_OPL_MOD = [0, 1, 2, 8, 9, 10, 16, 17, 18];    // each channel's modulator slot; its carrier is 3 on
const FM_NONE = new Uint8Array(5);
function fmOplEntry(ops, c0a, c0b, four) {             // ops: carrier 1, modulator 1, carrier 2, modulator 2
  const e = new Uint8Array(66);
  e[39] = four ? 1 : 0; e[40] = c0a; e[41] = c0b;
  ops.forEach((o, k) => e.set(o, 42 + 5 * k));
  return e;
}
const fmOplOp = (R, base, slot, waveMask) => { const s = base + slot; return [R[s + 0x20], R[s + 0x40], R[s + 0x60], R[s + 0x80], R[s + 0xE0] & waveMask]; };
const fmOplWaves = (k, R) => (k.id === 'opl3' ? (R[0x105] & 1 ? 7 : 3) : k.id === 'opl2' && R[0x01] & 0x20 ? 3 : 0);
function fmDeep(b, bd) {                                // 0xBD: vibrato 14 cents, tremolo 4.8 dB
  if (b[93] === 1 && bd & 0x40) b[95] = 28;
  if (b[101] === 2 && bd & 0x80) b[103] = 109;
  return b;
}
const fmMidi = (fnum, hz) => (fnum ? 69 + 12 * Math.log2(hz / 440) : null);
// One operator alone (a drum): on operator 2 as the converters do, noise for the noisy ones.
function fmDrumInstrument(op, noise) {
  const [o] = oplOperator(op), b = new Uint8Array(INSTRUMENT_SIZE);
  if (noise) { o[0] = 4; o[4] = 0; o[5] = 0; }
  b.set(o, 20); b[80] = 7; b[82] = 255; b[90] = 255;
  return b;
}
const FM_DRUM_UP = [0, 24, 0, 36, 36];                   // the noisy drums a few octaves above their channel

function fmOplVoices(k, approx) {
  const fs = k.clock / (k.id === 'opl3' ? 288 : 72), out = [];
  const pitch = (R, base, c) => {
    const fnum = ((R[base + 0xB0 + c] & 3) << 8) | R[base + 0xA0 + c], block = (R[base + 0xB0 + c] >> 2) & 7;
    return fmMidi(fnum, fnum * fs * 2 ** block / 1048576);
  };
  const state = (tk, ch) => {
    const R = k.ticks[tk].r, port = ch >= 9 ? 1 : 0, c = ch % 9, neu = k.id === 'opl3' && (R[0x105] & 1) === 1;
    const pair = c < 6 ? (c % 3) + 3 * port : -1, four = neu && pair >= 0 && ((R[0x104] >> pair) & 1) === 1;
    return { R, base: port * 256, c, neu, four: four && c < 3, idle: (four && c >= 3) || (port === 0 && c >= 6 && (R[0xBD] & 0x20) !== 0) };
  };
  for (let ch = 0; ch < k.chans; ch++) {
    out.push({
      label: `${k.name} ${ch + 1}`,
      sound(tk) {
        const { R, base, c, neu, four } = state(tk, ch), wm = fmOplWaves(k, R), m1 = FM_OPL_MOD[c], op = (s) => fmOplOp(R, base, s, wm);
        const e = four ? fmOplEntry([op(m1 + 3), op(m1), op(FM_OPL_MOD[c + 3] + 3), op(FM_OPL_MOD[c + 3])], R[base + 0xC0 + c], R[base + 0xC3 + c], true)
          : fmOplEntry([op(m1 + 3), op(m1), FM_NONE, FM_NONE], R[base + 0xC0 + c], 0, false);
        const b = fmDeep(oplInstrument(e, approx)[0], R[0xBD]), lr = neu ? (R[base + 0xC0 + c] >> 4) & 3 : 3;
        return { bytes: b, midi: pitch(R, base, c), x: fmPan(lr & 1, lr & 2), volume: lr ? fmCarrierGain(b) : 0,
          name: `${k.name} ${four ? '4-op ' : ''}(algorithm ${b[80]})` };
      },
      strike: (tk) => k.ticks[tk].x[ch] > 0 && !state(tk, ch).idle,
      on: (tk) => { const { R, base, c, idle } = state(tk, ch); return !idle && (R[base + 0xB0 + c] & 0x20) !== 0; },
    });
  }
  // rhythm mode: channel 7's pair, then single operators of channels 8 and 9
  const DRUM_SLOT = [-1, FM_OPL_MOD[7] + 3, FM_OPL_MOD[8], FM_OPL_MOD[8] + 3, FM_OPL_MOD[7]];
  for (let d = 0; d < 5; d++) {
    const c = d === 0 ? 6 : d === 1 || d === 4 ? 7 : 8, bit = 0x10 >> d;
    out.push({
      label: `${k.name} ${FM_DRUMS[d].toLowerCase()}`,
      sound(tk) {
        const R = k.ticks[tk].r, wm = fmOplWaves(k, R), m = pitch(R, 0, c);
        const b = d === 0 ? fmDeep(oplInstrument(fmOplEntry([fmOplOp(R, 0, 19, wm), fmOplOp(R, 0, 16, wm), FM_NONE, FM_NONE], R[0xC6], 0, false), approx)[0], R[0xBD])
          : fmDrumInstrument(fmOplOp(R, 0, DRUM_SLOT[d], wm), d !== 2);
        return { bytes: b, midi: m === null ? null : m + FM_DRUM_UP[d], volume: fmCarrierGain(b), name: `${k.name} ${FM_DRUMS[d]}` };
      },
      strike: (tk) => k.ticks[tk].x[k.chans + d] > 0,
      on: (tk) => { const R = k.ticks[tk].r; return (R[0xBD] & 0x20) !== 0 && (R[0xBD] & bit) !== 0; },
    });
  }
  return out;
}

// YM2413: the ROM's 15 instruments and 3 rhythm patches, as dumped in emu2413
// 1.7.1 (Mitsutaka Okazaki, MIT): per patch the modulator's and carrier's
// AM/VIB/EG/KSR/MULT, KSL/TL, KSL/DC/DM/FB, AR/DR, SL/RR.
export const FM_OPLL_ROM = Uint8Array.of(
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,     // 0: the game's own (registers 0-7)
  0x71, 0x61, 0x1e, 0x17, 0xd0, 0x78, 0x00, 0x17,     // 1: violin
  0x13, 0x41, 0x1a, 0x0d, 0xd8, 0xf7, 0x23, 0x13,     // 2: guitar
  0x13, 0x01, 0x99, 0x00, 0xf2, 0xc4, 0x21, 0x23,     // 3: piano
  0x11, 0x61, 0x0e, 0x07, 0x8d, 0x64, 0x70, 0x27,     // 4: flute
  0x32, 0x21, 0x1e, 0x06, 0xe1, 0x76, 0x01, 0x28,     // 5: clarinet
  0x31, 0x22, 0x16, 0x05, 0xe0, 0x71, 0x00, 0x18,     // 6: oboe
  0x21, 0x61, 0x1d, 0x07, 0x82, 0x81, 0x11, 0x07,     // 7: trumpet
  0x33, 0x21, 0x2d, 0x13, 0xb0, 0x70, 0x00, 0x07,     // 8: organ
  0x61, 0x61, 0x1b, 0x06, 0x64, 0x65, 0x10, 0x17,     // 9: horn
  0x41, 0x61, 0x0b, 0x18, 0x85, 0xf0, 0x81, 0x07,     // 10: synthesizer
  0x33, 0x01, 0x83, 0x11, 0xea, 0xef, 0x10, 0x04,     // 11: harpsichord
  0x17, 0xc1, 0x24, 0x07, 0xf8, 0xf8, 0x22, 0x12,     // 12: vibraphone
  0x61, 0x50, 0x0c, 0x05, 0xd2, 0xf5, 0x40, 0x42,     // 13: synthesizer bass
  0x01, 0x01, 0x55, 0x03, 0xe9, 0x90, 0x03, 0x02,     // 14: acoustic bass
  0x41, 0x41, 0x89, 0x03, 0xf1, 0xe4, 0xc0, 0x13,     // 15: electric guitar
  0x01, 0x01, 0x18, 0x0f, 0xdf, 0xf8, 0x6a, 0x6d,     // rhythm: bass drum
  0x01, 0x01, 0x00, 0x00, 0xc8, 0xd8, 0xa7, 0x68,     // rhythm: hi-hat (modulator), snare (carrier)
  0x05, 0x01, 0x00, 0x00, 0xf8, 0xaa, 0x59, 0x55);    // rhythm: tom (modulator), cymbal (carrier)
export const FM_OPLL_NAMES = ['Own tone', 'Violin', 'Guitar', 'Piano', 'Flute', 'Clarinet', 'Oboe', 'Trumpet', 'Organ', 'Horn',
  'Synthesizer', 'Harpsichord', 'Vibraphone', 'Synthesizer bass', 'Acoustic bass', 'Electric guitar'];
// A patch's operators as OPL registers [20, 40, 60, 80, E0]; tl: the carrier's (or both, for a drum), rr: its key-off rate.
const fmOpllMod = (p, tl = p[2] & 63) => [p[0], (p[2] & 0xC0) | tl, p[4], p[6], (p[3] >> 3) & 1];
const fmOpllCar = (p, tl, rr = p[7] & 15) => [p[1], (p[3] & 0xC0) | tl, p[5], (p[7] & 0xF0) | rr, (p[3] >> 4) & 1];

function fmOpllVoices(k, approx) {
  const out = [], hzOf = (R, c) => {
    const fnum = ((R[0x20 + c] & 1) << 8) | R[0x10 + c];
    return fmMidi(fnum, fnum * k.clock / 72 * 2 ** ((R[0x20 + c] >> 1) & 7) / 524288);
  };
  const patch = (R, n) => (n ? FM_OPLL_ROM.subarray(8 * n, 8 * n + 8) : R.subarray(0, 8));
  const twoOp = (p, car) => {                           // a 2-op FM instrument; decaying tones fade at the patch's rate while held
    const b = fmDeep(oplInstrument(fmOplEntry([car, fmOpllMod(p), FM_NONE, FM_NONE], (p[3] & 7) << 1, 0, false), approx)[0], 0xC0);
    b[28] = p[1] & 0x20 ? 0 : oplOperator(fmOpllCar(p, 0))[0][8];
    return b;
  };
  const rhythm = (R, c) => c >= 6 && (R[0x0E] & 0x20) !== 0;
  for (let c = 0; c < 9; c++) {
    out.push({
      label: `${k.name} ${c + 1}`,
      sound(tk) {
        const R = k.ticks[tk].r, n = R[0x30 + c] >> 4, p = patch(R, n);
        const b = twoOp(p, fmOpllCar(p, (R[0x30 + c] & 15) << 2, R[0x20 + c] & 0x20 ? 5 : p[1] & 0x20 ? p[7] & 15 : 7));
        return { bytes: b, midi: hzOf(R, c), volume: fmCarrierGain(b), name: `${k.name} ${FM_OPLL_NAMES[n]}` };
      },
      strike: (tk) => k.ticks[tk].x[c] > 0 && !rhythm(k.ticks[tk].r, c),
      on: (tk) => { const R = k.ticks[tk].r; return (R[0x20 + c] & 0x10) !== 0 && !rhythm(R, c); },
    });
  }
  for (let d = 0; d < 5; d++) {
    const c = d === 0 ? 6 : d === 1 || d === 4 ? 7 : 8, bit = 0x10 >> d;
    out.push({
      label: `${k.name} ${FM_DRUMS[d].toLowerCase()}`,
      sound(tk) {
        const R = k.ticks[tk].r, m = hzOf(R, c);
        let b;
        if (d === 0) { const p = patch(R, 16); b = twoOp(p, fmOpllCar(p, (R[0x36] & 15) << 2)); }
        else {
          const p = patch(R, c === 7 ? 17 : 18), tl = (d === 2 || d === 4 ? R[0x30 + c] >> 4 : R[0x30 + c] & 15) << 2;
          b = fmDrumInstrument(d === 2 || d === 4 ? fmOpllMod(p, tl) : fmOpllCar(p, tl), d !== 2);
        }
        return { bytes: b, midi: m === null ? null : m + FM_DRUM_UP[d], volume: fmCarrierGain(b), name: `${k.name} ${FM_DRUMS[d]}` };
      },
      strike: (tk) => k.ticks[tk].x[9 + d] > 0,
      on: (tk) => { const R = k.ticks[tk].r; return (R[0x0E] & 0x20) !== 0 && (R[0x0E] & bit) !== 0; },
    });
  }
  return out;
}

function fmOpmVoices(k) {
  return Array.from({ length: 8 }, (_, ch) => ({
    label: `${k.name} ${ch + 1}`,
    sound(tk) { const s = fmOpmSound(k.ticks[tk].r, ch, k.clock); s.name = `${k.name} (algorithm ${s.bytes[80]})`; return s; },
    strike: (tk) => k.ticks[tk].x[ch] > 0,
    on: (tk) => k.ticks[tk].keys[ch] !== 0,
  }));
}

// ---------------------------------------------------------------- the channels

// The chips' channels as song channels through vgmSong's channel(sound,
// keyed), at most room of them. -> { notes, lost, names } for the song's notes.
export function fmChannels(rec, channel, room, first) {
  const last = rec.end, approx = {}, res = { notes: [], lost: [], names: [] };
  const voices = [];
  for (const k of rec.fm.chips) {
    if (!k.writes) continue;
    res.names.push(k.name);
    const list = k.id === 'opm' ? fmOpmVoices(k) : k.id === 'opll' ? fmOpllVoices(k, approx) : fmOplVoices(k, approx);
    if (k.adpcm) res.lost.push(`The Y8950's ADPCM samples are not carried over (${k.adpcm} writes).`);
    for (const vc of list) {
      const st = new Uint8Array(last), on = new Uint8Array(last);
      let any = false;
      for (let t = 0; t < last && t < k.ticks.length; t++) { st[t] = vc.strike(t) ? 1 : 0; on[t] = vc.on(t) ? 1 : 0; any ||= st[t] === 1; }
      if (any) voices.push({ ...vc, st, on });
    }
  }
  if (!voices.length) return res;
  const chips = res.names.length > 1 ? `${res.names.slice(0, -1).join(', ')} and ${res.names[res.names.length - 1]}` : res.names[0];
  const keyed = (st, on) => (tk) => ({ strike: st[tk] === 1, on: on[tk] === 1 });
  if (room <= 0) { res.lost.push(`No channel is left for the ${chips}: its ${voices.length} channels are left out.`); return res; }
  if (voices.length <= room) {
    for (const vc of voices) channel((tk) => vc.sound(tk), keyed(vc.st, vc.on));
    res.notes.push(`${voices.length > 1 ? `Channels ${first}-${first + voices.length - 1}` : `Channel ${first}`} the ${chips}: ` +
      `${voices.map((vc) => vc.label).join(', ')}.`);
  } else {
    // notes packed onto room channels: a free one (the voice's last, else the one quiet longest), else the one sounding longest
    const notes = [];
    voices.forEach((vc, i) => {
      for (let t = 0; t < last; t++) if (vc.st[t]) { let e = t + 1; while (e < last && vc.on[e] && !vc.st[e]) e++; notes.push({ i, t, e }); }
    });
    notes.sort((a, b) => a.t - b.t || a.i - b.i);
    const lanes = Array.from({ length: room }, () => ({ owner: new Int16Array(last).fill(-1), start: new Uint8Array(last), end: -1, from: -1, voice: -1, used: false }));
    let cut = 0;
    for (const n of notes) {
      let best = null;
      for (const l of lanes) {
        if (l.end > n.t) continue;
        if (!best || (l.voice === n.i) > (best.voice === n.i) || ((l.voice === n.i) === (best.voice === n.i) && l.end < best.end)) best = l;
      }
      if (!best) { best = lanes.reduce((a, b) => (b.from < a.from ? b : a)); cut++; }
      best.owner.fill(n.i, n.t, n.e); best.start[n.t] = 1;
      best.end = n.e; best.from = n.t; best.voice = n.i; best.used = true;
    }
    const used = lanes.filter((l) => l.used);
    for (const l of used) {
      const tail = new Int16Array(last);
      let p = l.owner.find((x) => x >= 0);
      for (let t = 0; t < last; t++) { if (l.owner[t] >= 0) p = l.owner[t]; tail[t] = p; }
      channel((tk) => voices[tail[tk]].sound(tk), (tk) => ({ strike: l.start[tk] === 1, on: l.owner[tk] >= 0 }));
    }
    res.notes.push(`Channels ${first}-${first + used.length - 1} the ${chips}'s ${voices.length} channels (${voices.map((vc) => vc.label).join(', ')}), ` +
      `packed: each note on a free channel.`);
    res.lost.push(`The ${chips}'s ${voices.length} channels are packed onto ${used.length}, so the notes sit on other channels than on the chip` +
      (cut ? `; ${cut === 1 ? 'one note is' : `${cut} notes are`} cut short where more than ${room} sounded at once.` : '.'));
  }
  const kinds = Object.keys(approx);
  if (kinds.length) res.lost.push(`Approximated: ${kinds.join('; ')}.`);
  return res;
}
