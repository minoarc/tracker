// SPDX-License-Identifier: GPL-3.0-only
// SNES music (.spc): a snapshot of the SNES sound module, its sound driver
// run on the emulated SPC700 (spc700.js), and what it writes to the S-DSP
// turned into a song.
//
// Like a SID tune, an .spc is a program caught mid-run (64 KB of RAM, the
// processor's registers, the DSP's 128 registers, ID666 tags), so the music is
// never read as data: the driver runs, and only what reaches the DSP counts.
// Each tick (a few periods of the timer the driver reads, at most
// SPC_MAX_HZ a second, ending just before its bursts of writes) the DSP's
// registers are read as they stand: each of the 8 voices is a channel, a
// key-on (KON) strikes a note, a key-off (KOFF) releases it, and
//   - the voice's source (SRCN) in the sample directory (DIR) is a BRR
//     sample, decoded to 16-bit PCM at 32 kHz with its loop (the loop's
//     blocks decoded again with the filter history they really have), each
//     distinct one a sample shared by every note playing it;
//   - the pitch (P, 0x1000 the sample's own rate) is the nearest note above
//     or below the sample's base, and what it does after is bends;
//   - ADSR -> attack, decay, sustain, sustain_decay and an 8 ms release;
//     GAIN direct -> the channel's volume, GAIN rising -> the attack, GAIN
//     falling at a key-on -> a decay to nothing, falling later -> a release;
//   - VOL L/R (times the master volume) -> the channel's volume and position;
//   - the noise generator (NON) -> the synth's noise, its pitch approximated.
// Each distinct sample and envelope is an instrument, playing on operator 4
// as module samples do, with the envelope changes during a note as patches.
// Not carried over: echo and its FIR filter, pitch modulation, inverted
// (surround) volumes. The tune runs until it repeats itself (the song's
// loop), falls silent or holds still, or to the ID666 length and fade.

import { CH, INSTRUMENT_SIZE, hex2, msEnv } from './format.js';
import { WAVE_SAMPLE, setU32 } from './waves.js';
import { bestEffort } from './song.js';
import { SID_HOLD_AFTER_S, SID_HOLD_S, SID_SILENT_S, SID_TAIL_S, SID_WINDOW_S, sidTiming } from './sid.js';
import { SPC_CLOCK, Spc700 } from './spc700.js';

export const SPC_MAGIC = 'SNES-SPC700 Sound File Data';
export const SPC_RATE = 32000;                         // the DSP's sample rate
export const SPC_MAX_HZ = 125;                         // ticks a second at most
export const SPC_PROBE_S = 0.5;                        // run this long first to find the driver's timer
export const SPC_BRR_MAX = 7282;                       // blocks in 64 KB: a sample without an end flag stops there
// the DSP's envelope and noise rates: samples between steps (0: never)
export const SPC_RATES = [0, 2048, 1536, 1280, 1024, 768, 640, 512, 384, 320, 256, 192, 160, 128, 96, 80,
  64, 48, 40, 32, 24, 20, 16, 12, 10, 8, 6, 5, 4, 3, 2, 1];
export const SPC_FALL = 1267;                          // exponential steps to fall about 43 dB: the synth's "to silence"

export const isSpc = (b) => b.length >= 0x10180 && String.fromCharCode(...b.subarray(0, 27)) === SPC_MAGIC;

// The snapshot: registers, RAM, DSP registers and the ID666 tags (text or
// binary form; an extended xid6 block's names over them).
export function readSpcFile(buf) {
  const d = new Uint8Array(buf);
  if (!isSpc(d)) throw new Error('not an SPC file');
  const text = (o, n) => String.fromCharCode(...d.subarray(o, o + n)).replace(/\0.*$/s, '').replace(/[\x00-\x1f]/g, '').trim();
  const digits = (o, n) => { for (let i = 0; i < n && d[o + i]; i++) if (d[o + i] < 0x30 || d[o + i] > 0x39) return false; return true; };
  const f = { pc: d[0x25] | d[0x26] << 8, a: d[0x27], x: d[0x28], y: d[0x29], psw: d[0x2A], sp: d[0x2B],
    ram: d.slice(0x100, 0x10100), dsp: d.slice(0x10100, 0x10180), extra: d.length >= 0x10200 ? d.slice(0x101C0, 0x10200) : null,
    title: '', game: '', dumper: '', comments: '', artist: '', seconds: 0, fadeMs: 0 };
  if (d[0x23] === 26) {
    Object.assign(f, { title: text(0x2E, 32), game: text(0x4E, 32), dumper: text(0x6E, 16), comments: text(0x7E, 32) });
    if (digits(0xA9, 3) && digits(0xAC, 5)) { f.seconds = +text(0xA9, 3) || 0; f.fadeMs = +text(0xAC, 5) || 0; }
    else { f.seconds = d[0xA9] | d[0xAA] << 8 | d[0xAB] << 16; f.fadeMs = (d[0xAC] | d[0xAD] << 8 | d[0xAE] << 16 | d[0xAF] << 24) >>> 0; }
    const a = d[0xB0] < 0x20 || (d[0xB0] >= 0x30 && d[0xB0] <= 0x39) ? 0xB1 : 0xB0;   // the text form has the artist one byte later
    f.artist = text(a, 32);
  }
  if (d.length >= 0x10208 && String.fromCharCode(...d.subarray(0x10200, 0x10204)) === 'xid6') {
    const end = Math.min(d.length, 0x10208 + (d[0x10204] | d[0x10205] << 8 | d[0x10206] << 16));
    for (let o = 0x10208; o + 4 <= end;) {
      const id = d[o], type = d[o + 1], len = d[o + 2] | d[o + 3] << 8;
      if (type === 1 && len && o + 4 + len <= end) { const s = text(o + 4, len); if (s && id >= 1 && id <= 3) f[['', 'title', 'game', 'artist'][id]] = s; }
      o += 4 + (type === 0 ? 0 : (len + 3) & ~3);
    }
  }
  return f;
}

// The sound module as the snapshot left it.
export function spcMachine(f, onDsp) {
  const m = new Spc700(onDsp);
  m.ram.set(f.ram);
  Object.assign(m, { a: f.a, x: f.x, y: f.y, psw: f.psw, sp: f.sp, pc: f.pc });
  m.dsp.set(f.dsp);
  m.ports.set(f.ram.subarray(0xF4, 0xF8));
  m.dspAddr = f.ram[0xF2];
  m.control = f.ram[0xF1];
  m.timers.forEach((t, i) => { t.target = f.ram[0xFA + i]; t.out = f.ram[0xFD + i] & 15; });
  if (f.extra && m.control & 0x80) m.ram.set(f.extra, 0xFFC0);
  return m;
}

// The tick: run SPC_PROBE_S, take the timer the driver reads most, a whole
// number of its periods at most SPC_MAX_HZ apart, cut where the DSP writes
// start after the longest quiet stretch of a period.
export function spcTiming(f) {
  const writes = [], m = spcMachine(f, (r, v, c) => { writes.push(c); });
  m.run(SPC_CLOCK * SPC_PROBE_S);
  let timer = -1;
  m.timers.forEach((t, i) => { if (t.reads && (m.control >> i) & 1 && (timer < 0 || t.reads > m.timers[timer].reads)) timer = i; });
  if (timer < 0) return { timer, k: 1, cycles: Math.round(SPC_CLOCK / SPC_MAX_HZ), phase: 0 };
  const t = m.timers[timer], period = t.div * (t.target || 256), k = Math.max(1, Math.ceil(SPC_CLOCK / period / SPC_MAX_HZ));
  const bins = Math.max(1, period >> 4), seen = new Uint8Array(bins);
  for (const c of writes) seen[Math.floor((c % period) / 16) % bins] = 1;
  let phase = 0, best = 0;
  if (seen.some(Boolean)) for (let i = 0; i < bins; i++) {
    if (seen[i] || !seen[(i + bins - 1) % bins]) continue;   // not where a quiet stretch starts
    let n = 0;
    while (!seen[(i + n) % bins]) n++;
    if (n > best) { best = n; phase = ((i + n) % bins) * 16; }
  }
  return { timer, k, cycles: k * period, phase };
}

// ---------------------------------------------------------------- BRR samples

// Decode BRR blocks from `addr` until one with the end flag (or SPC_BRR_MAX),
// with the filter history `hist` ([previous, the one before], carried on);
// the samples are pushed to `out`. Returns the last block's header.
export function spcBrrBlocks(ram, addr, hist, out) {
  for (let n = 0; n < SPC_BRR_MAX; n++) {
    const h = ram[addr], shift = h >> 4, filter = h & 0x0C;
    for (let i = 0; i < 16; i++) {
      const b = ram[(addr + 1 + (i >> 1)) & 0xFFFF], nib = ((i & 1 ? b : b >> 4) << 28) >> 28;
      let s = shift >= 13 ? (nib < 0 ? -2048 : 0) : (nib << shift) >> 1;
      const p1 = hist[0], p2 = hist[1] >> 1;
      if (filter >= 8) {
        s += p1 - p2;
        if (filter === 8) s += (p2 >> 4) + ((p1 * -3) >> 6);
        else s += ((p1 * -13) >> 7) + ((p2 * 3) >> 4);
      } else if (filter) s += (p1 >> 1) + ((-p1) >> 5);
      s = s < -32768 ? -32768 : s > 32767 ? 32767 : s;
      s = ((s * 2) << 16) >> 16;                       // kept as 15 bits, doubled
      hist[1] = hist[0]; hist[0] = s;
      out.push(s);
    }
    if (h & 1) return h;
    addr = (addr + 9) & 0xFFFF;
  }
  return 0;
}

// A sample from its directory entry: { pcm (Int16Array), loopStart, loopLength }.
// A looping sample's loop is decoded again with the history it has when it
// loops (until two passes agree), so it repeats without a click.
export function spcBrr(ram, start, loop) {
  const hist = [0, 0], a = [], endA = spcBrrBlocks(ram, start, hist, a);
  if ((endA & 3) !== 3) return { pcm: Int16Array.from(a), loopStart: 0, loopLength: 0 };
  let body = [];
  const endB = spcBrrBlocks(ram, loop, hist, body);
  if ((endB & 3) !== 3) return { pcm: Int16Array.from(a.concat(body)), loopStart: 0, loopLength: 0 };
  for (let k = 0; k < 4; k++) {
    const next = [];
    spcBrrBlocks(ram, loop, hist, next);
    const same = next.length === body.length && next.every((x, i) => x === body[i]);
    body = next;
    if (same) break;
  }
  const off = (loop - start) & 0xFFFF, inside = off % 9 === 0 && off / 9 < a.length / 16;
  const head = inside ? a.slice(0, off / 9 * 16) : a;
  return { pcm: Int16Array.from(head.concat(body)), loopStart: head.length, loopLength: body.length };
}

// The sample voice v plays if keyed on now: decoded once per distinct BRR data.
function spcSampleAt(m, v, rec) {
  const ram = m.ram, e = ((m.dsp[0x5D] << 8) + 4 * m.dsp[v * 16 + 4]) & 0xFFFF, at = (o) => ram[(e + o) & 0xFFFF];
  const start = at(0) | at(1) << 8, loop = at(2) | at(3) << 8;
  let h = 2166136261, n = 0;
  for (const s of [start, loop]) for (let a = s, k = 0; k < SPC_BRR_MAX; k++, a = (a + 9) & 0xFFFF) {
    for (let i = 0; i < 9; i++) h = Math.imul(h ^ ram[(a + i) & 0xFFFF], 16777619);
    n++;
    if (ram[a] & 1) break;
  }
  const key = `${start}:${loop}:${h >>> 0}:${n}`;
  if (!rec.sampleKeys.has(key)) rec.sampleKeys.set(key, rec.samples.push(Object.assign(spcBrr(ram, start, loop), { srcn: m.dsp[v * 16 + 4], start })) - 1);
  return rec.sampleKeys.get(key);
}

// ---------------------------------------------------------------- running the driver

// Run the snapshot `f` (readSpcFile) and record the DSP tick by tick.
// options: seconds (a fixed length; else until it repeats itself, falls
// silent or holds still, up to maxSeconds).
export function runSpc(f, options = {}) {
  const timing = spcTiming(f), cpt = timing.cycles, hz = SPC_CLOCK / cpt;
  const rec = { hz, timing, regs: [], ticks: [], samples: [], sampleKeys: new Map(), end: null, stopped: -1, fixed: 0 };
  const rises = new Uint8Array(8), struck = new Int32Array(8);
  let keyed = 0;
  const m = spcMachine(f, (r, v) => {
    if (r === 0x4C) {
      for (let i = 0; i < 8; i++) if ((v >> i) & 1 && !((m.dsp[0x5C] >> i) & 1)) { rises[i]++; struck[i] = spcSampleAt(m, i, rec); keyed |= 1 << i; }
    } else if (r === 0x5C) keyed &= ~v;
    else if (r === 0x6C && v & 0x80) keyed = 0;       // soft reset: every voice off
  });
  const idTotal = f.seconds ? f.seconds + f.fadeMs / 1000 : 0;
  const fixed = options.seconds ? Math.round(options.seconds * hz) : 0;
  const limit = fixed || Math.round((options.maxSeconds || (idTotal ? Math.min(600, 2 * idTotal + 30) : 600)) * hz);
  const keyIds = new Map(), keys = [];
  let next = timing.phase || cpt;
  for (let t = 0; t < limit; t++) {
    const before = keyed;
    rises.fill(0); struck.fill(-1);
    m.run(next); next += cpt;
    const r = m.dsp.slice();
    rec.regs.push(r);
    rec.ticks.push({ before, keyed, rises: rises.slice(), sample: struck.slice() });
    // the music of the tick, for finding where it repeats
    let key = `${keyed}|${rises.join('')}|${r[0x0C]},${r[0x1C]},${r[0x3D]},${r[0x6C] & 0x1F}`;
    for (let v = 0; v < 8; v++) { const o = 16 * v; key += `|${r[o]},${r[o + 1]},${r[o + 2]},${r[o + 3]},${r[o + 4]},${r[o + 5]},${r[o + 6]},${r[o + 7]}`; }
    if (!keyIds.has(key)) keyIds.set(key, keyIds.size);
    keys.push(keyIds.get(key));
    if (m.stopped >= 0) break;
    if (!fixed && t > 0 && t % Math.round(30 * hz) === 0) { rec.end = spcEnds(keys, rec, hz); if (rec.end) break; }
  }
  if (!fixed && !rec.end) rec.end = spcEnds(keys, rec, hz);
  rec.stopped = m.stopped; rec.fixed = fixed; rec.limit = limit;
  return rec;
}

// Where the music ends: as the registers repeat (spcEnd), or else as the
// notes do (spcNoteLoop) if that comes before any silence.
function spcEnds(keys, rec, hz) {
  const end = spcEnd(keys, rec.ticks, hz);
  if (end && end.silent === undefined) return end;
  const notes = spcNoteLoop(rec.ticks, rec.regs, hz);
  return notes && (!end || notes.loop + notes.length <= end.silent) ? notes : end;
}

// A driver whose tempo is a fraction of its timer (an accumulator, say)
// strikes its notes a tick early or late from one turn to the next, so its
// registers never repeat exactly. Its notes do: the same keys-on, in the same
// order, the same distance apart give or take SPC_JITTER ticks, from some
// point to the end of the recording, for a turn and SID_WINDOW_S more.
export const SPC_JITTER = 2;
export function spcNoteLoop(ticks, regs, hz) {
  const at = [], ks = [], ids = new Map();
  ticks.forEach((k, t) => {
    if (!k.rises.some(Boolean)) return;
    const r = regs[t];
    let key = '';
    for (let v = 0; v < 8; v++) if (k.rises[v]) { const o = 16 * v; key += `|${v}:${k.rises[v]},${Array.from(r.subarray(o, o + 8)).join(',')}`; }
    if (!ids.has(key)) ids.set(key, ids.size);
    at.push(t); ks.push(ids.get(key));
  });
  const n = at.length, w = SID_WINDOW_S * hz;
  for (let p = 1; 2 * p <= n; p++) {
    let i = n - p - 1, lo = Infinity, hi = -Infinity;
    for (; i >= 0 && ks[i] === ks[i + p]; i--) {
      const d = at[i + p] - at[i];
      if (Math.max(hi, d) - Math.min(lo, d) > SPC_JITTER) break;
      lo = Math.min(lo, d); hi = Math.max(hi, d);
    }
    const i0 = i + 1;
    if (n - i0 < 2 * p) continue;                      // not even two turns
    const length = at[i0 + p] - at[i0];
    if (at[n - 1] - at[i0] >= length + w) return { loop: at[i0], length, byNotes: true };
  }
  return null;
}

// Where the music ends, as sidEnd finds it: { loop, length }, { held, length } or { silent }; null if none.
export function spcEnd(keys, ticks, hz) {
  const n = keys.length, w = Math.round(SID_WINDOW_S * hz), quiet = Math.round(SID_SILENT_S * hz);
  const same = (a, b, len) => { for (let i = 0; i < len; i++) if (keys[a + i] !== keys[b + i]) return false; return true; };
  let silent = -1;
  for (let t = 1, run = 1; t < n; t++) {
    run = keys[t] === keys[t - 1] ? run + 1 : 1;
    if (run >= quiet && !ticks[t].keyed) { silent = t - quiet + 1; break; }
  }
  const tail = n - w;
  if (tail > w) {
    let p = -1;
    for (let q = tail - w - 1; q >= 0; q--) if (keys[q] === keys[tail] && same(q, tail, w)) { p = q; break; }
    if (p >= 0) {
      let length = tail - p;
      for (let d = 1; d < length; d++) if (length % d === 0 && same(tail - length, tail - length + d, length - d)) { length = d; break; }
      for (let t = 0; t + length + w <= n; t++) if (same(t, t + length, w)) {
        if (silent >= 0 && silent <= t) break;
        if (length < SID_HOLD_S * hz && t > SID_HOLD_AFTER_S * hz) return { held: t, length };
        return { loop: t, length };
      }
    }
  }
  return silent >= 0 ? { silent } : null;
}

// ---------------------------------------------------------------- the song

// ADSR / GAIN as the operator's envelope bytes [attack, decay, sustain,
// sustain_decay, release], a gain on the volume, and `falling`: the ms of a
// GAIN decrease (0 if none).
export function spcEnvelope(a1, a2, g) {
  const ms = (steps, rate) => (SPC_RATES[rate] ? steps * SPC_RATES[rate] * 1000 / SPC_RATE : 0), release = msEnv(8);
  if (a1 & 0x80) {
    const ar = a1 & 15, dr = (a1 >> 4) & 7, sl = a2 >> 5, sr = a2 & 31;
    return { bytes: [ar === 15 ? 0 : msEnv(ms(64, 2 * ar + 1)), msEnv(ms(SPC_FALL, 2 * dr + 16)), Math.round(255 * (sl + 1) / 8),
      sr ? msEnv(ms(SPC_FALL, sr)) : 0, release], gain: 1, falling: 0 };
  }
  if (!(g & 0x80)) return { bytes: [0, 0, 255, 0, release], gain: (g & 0x7F) / 127, falling: 0 };
  const mode = (g >> 5) & 3, rate = g & 31;
  if (!SPC_RATES[rate]) return { bytes: [0, 0, 255, 0, release], gain: 1, falling: 0 };   // rate 0: the level holds
  if (mode >= 2) return { bytes: [msEnv(ms(mode === 2 ? 64 : 112, rate)), 0, 255, 0, release], gain: 1, falling: 0 };   // linear, bent rise
  const t = ms(mode === 0 ? 64 : SPC_FALL, rate);                                          // linear, exponential fall
  return { bytes: [0, msEnv(t), 0, 0, release], gain: 1, falling: Math.max(1, t) };
}
export const SPC_ENV_OFFSETS = [72, 73, 74, 68, 75];   // operator 4: attack, decay, sustain, sustain_decay, release

// What voice v sounds like in one tick.
function spcSound(r, v) {
  const o = 16 * v, sv = (x) => (x << 24) >> 24, l = sv(r[o]), rr = sv(r[o + 1]), al = Math.abs(l), ar = Math.abs(rr);
  const mvol = Math.min(1, Math.max(Math.abs(sv(r[0x0C])), Math.abs(sv(r[0x1C]))) / 127);
  const env = spcEnvelope(r[o + 5], r[o + 6], r[o + 7]), noise = ((r[0x3D] >> v) & 1) === 1;
  const p = r[o + 2] | (r[o + 3] & 0x3F) << 8, nclk = SPC_RATES[r[0x6C] & 0x1F];
  return {
    amp: r[0x6C] & 0x40 ? 0 : Math.max(al, ar) / 128 * mvol * env.gain, env, noise,
    x: al + ar ? Math.max(-128, Math.min(127, Math.round(127 * (ar - al) / (al + ar)))) : 0,
    midi: noise ? (nclk ? 69 + 12 * Math.log2(SPC_RATE / nclk / 16 / 440) : null) : p ? 60 + 12 * Math.log2(p / 0x1000) : null,
    inverted: l < 0 || rr < 0, echo: ((r[0x4D] >> v) & 1) === 1 && (r[0x2C] || r[0x3C]) !== 0, pmod: v > 0 && ((r[0x2D] >> v) & 1) === 1,
  };
}

// The grid the strikes (ticks) fall on when it is not a whole number of
// ticks (a driver's tempo as a fraction of its timer): { s, phase } in
// ticks, followed along the notes; null if 97% of them do not fall within
// SPC_SNAP ticks of it, or if it is whole (the row grid finds that by itself).
export const SPC_SNAP = 1.51;
export function spcGrid(times) {
  if (times.length < 16) return null;
  const count = new Map();
  for (let k = 1; k < times.length; k++) { const d = times[k] - times[k - 1]; if (d >= 4) count.set(d, (count.get(d) || 0) + 1); }
  let v = 0, best = 0;
  for (const d of count.keys()) { const c = (count.get(d - 1) || 0) + count.get(d) + (count.get(d + 1) || 0); if (c > best) { best = c; v = d; } }
  if (!v) return null;
  let sum = 0, num = 0;
  for (const d of [v - 1, v, v + 1]) { sum += d * (count.get(d) || 0); num += count.get(d) || 0; }
  for (let m = 1; m <= 4; m++) {
    let s = sum / num / m, phase = times[0], n = 0, sk = 0, st = 0, skk = 0, skt = 0, kmax = 0;
    if (s < 4 * SPC_SNAP) break;
    for (const t of times) {
      const k = Math.round((t - phase) / s);
      if (Math.abs(t - phase - k * s) > SPC_SNAP) continue;
      n++; sk += k; st += t; skk += k * k; skt += k * t; kmax = Math.max(kmax, k);
      if (kmax >= 16) { s = (n * skt - sk * st) / (n * skk - sk * sk); phase = (st - s * sk) / n; }   // refitted once it spans 16 steps
    }
    if (n >= 0.97 * times.length) return Math.abs(s - Math.round(s)) < 0.02 ? null : { s, phase };
  }
  return null;
}

// The recording again at round(s) ticks a grid step: each tick of it reads
// the registers of the tick nearest in time, and each strike within SPC_SNAP
// ticks of the grid moves onto it, with its voice's registers (and the ticks it skips
// keep the voice as it was, so nothing bends early or back).
export function spcRegrid(rec, grid, last) {
  const { s, phase } = grid, d = Math.max(1, Math.round(s)), step = s / d, R = rec.regs.length;
  const raw = (t) => Math.round((t - phase) / step);
  const o = Math.max(0, -raw(0)), to = (t) => raw(t) + o;
  const snap = (t) => { const k = Math.round((t - phase) / s); return Math.abs(t - phase - k * s) <= SPC_SNAP ? k * d + o : to(t); };
  const n = Math.max(1, to(last) + 1), from = (j) => Math.max(0, Math.min(R - 1, Math.round(phase + (j - o) * step)));
  const regs = [], ticks = [];
  for (let j = 0; j < n; j++) {
    const b = from(j), k = rec.ticks[b];
    regs.push(rec.regs[b].slice());
    ticks.push({ before: k.before, keyed: k.keyed, rises: new Uint8Array(8), sample: new Int32Array(8).fill(-1) });
  }
  const voice = (j, v, t, keyedFrom) => {
    if (j < 0 || j >= n) return;
    regs[j].set(rec.regs[t].subarray(16 * v, 16 * v + 16), 16 * v);
    ticks[j].keyed = (ticks[j].keyed & ~(1 << v)) | (keyedFrom & (1 << v));
  };
  for (let t = 0; t < Math.min(last, R); t++) {
    const k = rec.ticks[t];
    if (!k.rises.some(Boolean)) continue;
    const j = Math.max(0, Math.min(n - 1, snap(t))), was = to(t);
    for (let v = 0; v < 8; v++) if (k.rises[v]) {
      for (let jj = was; jj < j; jj++) voice(jj, v, Math.max(0, t - 1), k.before);   // moved later: as before it
      for (let jj = j + 1; jj <= was; jj++) voice(jj, v, t, k.keyed);                 // moved earlier: as after it
      voice(j, v, t, k.keyed);
      ticks[j].rises[v] += k.rises[v]; ticks[j].sample[v] = k.sample[v];
    }
  }
  return { regs, ticks, hz: rec.hz * d / s, to, snap };
}

// The recording (runSpc) as a song: best effort, or exact with options.exact.
export function spcSong(f, rec, options = {}) {
  const { end, timing } = rec;
  let { regs, ticks, hz } = rec, last = regs.length, loopTick = -1, fadeFrom = -1, fadeLen = 0;
  if (end && end.loop !== undefined) { loopTick = end.loop; last = Math.min(regs.length, end.loop + end.length); }
  else if (end) last = Math.min(regs.length, (end.silent !== undefined ? end.silent : end.held) + Math.round(SID_TAIL_S * hz));
  else if (!rec.fixed && f.seconds) {
    fadeFrom = Math.min(regs.length, Math.round(f.seconds * hz));
    last = Math.min(regs.length, Math.round((f.seconds + f.fadeMs / 1000) * hz));
    fadeLen = last - fadeFrom;
  }
  const sec = (n) => `${(n / hz).toFixed(1)} s`;
  const told = [loopTick >= 0 ? `It repeats itself from ${sec(loopTick)}: looped there, ${sec(last - loopTick)} long` +
    (end.byNotes ? ' (its notes do; the driver\'s timing wavers by a tick from turn to turn).' : '.')
    : end && end.silent !== undefined ? `It falls silent at ${sec(end.silent)}.`
      : end && end.held !== undefined ? `It ends at ${sec(end.held)}, repeating ${sec(end.length)} over and over from there: cut ${SID_TAIL_S} s later.`
        : fadeFrom >= 0 ? `Cut at its ID666 length, ${sec(fadeFrom)}, fading out over ${sec(fadeLen)}.`
          : `Cut at ${sec(last)}${rec.fixed ? '' : ': it neither repeated itself nor fell silent before then'}.`];
  // best effort: notes a tick or so early or late from a grid of a fractional number of ticks are laid on it
  const strikes = [];
  for (let t = 0; t < ticks.length; t++) if (ticks[t].rises.some(Boolean)) strikes.push(t);   // all of them: a short loop has few
  const grid = options.exact ? null : spcGrid(strikes);
  if (grid) {
    const g = spcRegrid(rec, grid, last), mapLoop = (t) => (end && end.byNotes ? g.snap(t) : g.to(t));
    if (loopTick >= 0) { const a = mapLoop(loopTick), b = mapLoop(last); loopTick = a; last = b; }
    else { if (fadeFrom >= 0) { fadeFrom = g.to(fadeFrom); fadeLen = g.to(last) - fadeFrom; } last = g.to(last); }
    ({ regs, ticks, hz } = g);
    last = Math.min(last, regs.length);
    told.push(`Its notes fall on a grid of ${(grid.s * 1000 / rec.hz).toFixed(1)} ms, give or take a tick: laid on it, at ${hz.toFixed(2)} ticks a second.`);
  }
  const { tpb, bpm } = sidTiming(hz);
  const song = { name: f.title || f.game || '', auth: f.artist || '', licn: '', date: '',
    desc: ['SNES', f.game && f.title ? f.game : '', f.dumper ? 'SPC by ' + f.dumper : ''].filter(Boolean).join(', '),
    bpm, tpb, channels: 8, voices: Array.from({ length: 16 }, (_, i) => i), instruments: [], waves: [], patterns: [], order: [],
    loop: -1, notes: [], ticksPerRow: 1, rowsPerBeat: 4 };
  const waveOf = new Map(), instKey = new Map(), names = new Map(), count = { echo: 0, pmod: 0, noise: 0, inverted: 0 };
  const wave = (k) => {
    if (!waveOf.has(k)) {
      const s = rec.samples[k], data = new Uint8Array(s.pcm.length * 2), dv = new DataView(data.buffer);
      s.pcm.forEach((x, i) => dv.setInt16(2 * i, x, true));
      const base = `Sample ${hex2(s.srcn)}`, n = (names.get(base) || 0) + 1;
      names.set(base, n);
      waveOf.set(k, song.waves.push({ kind: 'sample', name: n > 1 ? `${base} (${n})` : base, frames: s.pcm.length,
        loopStart: s.loopStart, loopLength: s.loopLength, rate: SPC_RATE, root: 60, format: 0, data }) - 1);
    }
    return waveOf.get(k);
  };
  const instrument = (w, env) => {
    const key = `${w}|${env.bytes.join(',')}`;
    if (!instKey.has(key)) {
      const b = new Uint8Array(INSTRUMENT_SIZE), o = 60;
      b[o] = w < 0 ? 4 : WAVE_SAMPLE; b[o + 1] = 2; b[o + 3] = 255;
      SPC_ENV_OFFSETS.forEach((off, i) => { b[off] = env.bytes[i]; });
      if (w >= 0) setU32(b, o + 16, w);
      b[80] = 7; b[82] = 255;
      const base = w < 0 ? 'Noise' : song.waves[w].name, n = (names.get('i:' + base) || 0) + 1;
      names.set('i:' + base, n);
      instKey.set(key, song.instruments.push({ name: n > 1 ? `${base} (${n})` : base, bytes: b }) - 1);
    }
    return instKey.get(key);
  };
  const flat = [];
  for (let v = 0; v < 8; v++) {
    const events = new Map(), bit = 1 << v;
    const add = (t, op, ...args) => { if (!events.has(t)) events.set(t, []); events.get(t).push({ op, args: Uint8Array.from(args) }); };
    let inst = -1, eff = null, note = -1, bend = 0, held = false, vol = -1, x = 0, w = -1, fell = false, offNext = false;
    for (let t = 0; t < last; t++) {
      const r = regs[t], k = ticks[t], s = spcSound(r, v), strike = k.rises[v] > 0;
      if (offNext) { add(t, CH.OFF); held = false; offNext = false; }
      const fade = fadeFrom >= 0 && t >= fadeFrom ? Math.max(0, 1 - (t - fadeFrom) / Math.max(1, fadeLen)) : 1;
      const mv = Math.round(255 * Math.sqrt(Math.min(1, s.amp * fade)));
      if (mv !== vol) { add(t, CH.VOLUME, mv); vol = mv; }
      if (s.x !== x) { add(t, CH.POSITION, s.x & 0xFF, 0); x = s.x; }
      if (strike) {
        if (held || k.before & bit) add(t, CH.OFF);
        held = false;
        if (s.noise) w = -1; else if (k.sample[v] >= 0) w = wave(k.sample[v]);
        const ki = instrument(w, s.env);
        if (ki !== inst) { add(t, CH.INSTRUMENT, ki); inst = ki; eff = Uint8Array.from(song.instruments[ki].bytes); }
        fell = s.env.falling > 0;
        if (s.echo) count.echo++; if (s.pmod) count.pmod++; if (s.noise) count.noise++; if (s.inverted) count.inverted++;
      } else if (held && !(k.keyed & bit)) { add(t, CH.OFF); held = false; }
      else if (held && s.env.falling && !fell) {       // GAIN turned to a fall: the note's release
        const rel = msEnv(s.env.falling);
        if (eff[75] !== rel) { add(t, CH.PATCH, 75, rel); eff[75] = rel; }
        add(t, CH.OFF); held = false;
      } else if (held) SPC_ENV_OFFSETS.forEach((off, i) => { if (eff[off] !== s.env.bytes[i]) { add(t, CH.PATCH, off, s.env.bytes[i]); eff[off] = s.env.bytes[i]; } });
      if (s.midi !== null && strike) {
        note = Math.max(0, Math.min(127, Math.round(s.midi)));
        add(t, CH.NOTE, note); held = true; bend = 0;
        if (!(k.keyed & bit)) offNext = true;            // struck and released within the tick
      }
      if (note >= 0 && held && s.midi !== null) {
        const c = Math.max(-32768, Math.min(32767, Math.round((s.midi - note) * 100)));
        if (c !== bend) { add(t, CH.BEND, c & 0xFF, (c >> 8) & 0xFF); bend = c; }
      }
    }
    flat.push({ events, loopTick, endTick: last });
  }
  const out = bestEffort(song, flat, !!options.exact);
  const r0 = regs[Math.max(0, last - 1)] || new Uint8Array(128);
  out.notes.unshift(`An SNES SPC snapshot${f.game ? ` (${f.game})` : ''}, its driver run on an emulated SPC700 at ${rec.hz.toFixed(2)} ticks a second` +
    (timing.timer >= 0 ? ` (${timing.k > 1 ? timing.k + ' periods' : 'each period'} of timer ${timing.timer}).` : ' (it reads no timer).'), ...told);
  out.notes.push(`Channels 1-8 are the S-DSP's eight voices; ${song.waves.length} BRR samples, decoded to 16-bit at 32 kHz.`);
  out.lost = ['The song is rebuilt from what the sound driver wrote to the S-DSP: its notes, instruments and patterns are worked out ' +
    'from the DSP\'s registers, not read from the game\'s music data, so the patterns are not laid out as the composer wrote them.'];
  if (count.echo) out.lost.push(`Echo is not carried over (${count.echo} notes on voices with echo on; delay ${(r0[0x7D] & 15) * 16} ms, ` +
    `feedback ${(r0[0x0D] << 24) >> 24}, with its FIR filter): those notes sound dry.`);
  if (count.pmod) out.lost.push(`Pitch modulation is not carried over (${count.pmod} notes): those notes keep a steady pitch.`);
  if (count.noise) out.lost.push(`The noise generator plays as the synth's noise (${count.noise} notes), its pitch approximated.`);
  if (count.inverted) out.lost.push(`Inverted (negative) voice volumes play as plain ones (${count.inverted} notes): their surround effect is lost.`);
  if (rec.stopped >= 0) out.lost.push(`The SPC700 stopped (SLEEP or STOP at $${rec.stopped.toString(16).toUpperCase().padStart(4, '0')}); the song ends there.`);
  return out;
}

// An .spc as a song. options: seconds, maxSeconds, exact.
export function readSpc(buf, options = {}) {
  const f = readSpcFile(buf);
  return spcSong(f, runSpc(f, options), options);
}
