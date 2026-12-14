// SPDX-License-Identifier: GPL-3.0-only
// Game Boy music (.gbs): run on an emulated Game Boy, what it writes to the
// sound chip (the DMG APU) recorded, and that turned into a song. The same
// code makes the song of a VGM log of the Game Boy (vgm.js).
//
// A GBS file is the music code of a game with a header: where it loads,
// init (called once with the song number in A) and play (called each
// vblank, 59.73 a second, or each timer period the header's TMA and TAC
// set). It runs on the SM83 (sm83.js) over ROM banked by writes to
// $2000-$3FFF, work RAM, high RAM, the timer and the sound registers
// $FF10-$FF3F with wave RAM; nothing else of the machine is there.
//
// The APU is modelled as far as the music needs: the frame sequencer's
// length counters, envelopes and channel 1's sweep, so a note that ends on
// its own ends, and a swept pitch moves. Each tick the four channels are
// read as they stand, the way a SID tune's voices are (sid.js): a trigger
// strikes a note at the nearest pitch, pitch changes while it sounds
// (sweep, vibrato, slides) are bends, and each distinct sound is an
// instrument, with what changes during a note as patches of it:
//   - channels 1 and 2: a pulse, the duty its width, the volume envelope
//     (start volume, direction, step time) the instrument's envelope;
//   - channel 3: its 32 4-bit samples a wavetable (each distinct wave one,
//     shared), the volume shift its level;
//   - channel 4: the 15-bit LFSR the synth's noise, the 7-bit one (periodic
//     noise) a wavetable of its 127 steps at its own pitch;
//   - NR51's left/right bits the channel's position, NR50 its volume.

import { CH, INSTRUMENT_SIZE, msEnv, setField } from './format.js';
import { WAVE_TABLE, setU32 } from './waves.js';
import { bestEffort } from './song.js';
import { SID_HOLD_AFTER_S, SID_HOLD_S, SID_SILENT_S, SID_TAIL_S, SID_WINDOW_S, sidTiming } from './sid.js';
import { Sm83 } from './sm83.js';

export const GB_CLOCK = 4194304, GB_FRAME = 70224, GB_SEQ = 8192;   // cycles a second, a frame, a frame-sequencer step
export const GB_TIMER_DIV = [1024, 16, 64, 256];                       // TAC's input clock, cycles a count
export const GB_SENTINEL = 0x0000;                                     // a call returns here; the machine idles

export const isGbs = (b) => b.length >= 0x70 && b[0] === 0x47 && b[1] === 0x42 && b[2] === 0x53;

// The header (little-endian) and the code as a ROM: the code at its load address, in 16 KB banks.
export function readGbsFile(buf) {
  const d = new Uint8Array(buf);
  if (!isGbs(d)) throw new Error('not a GBS file');
  const u16 = (o) => d[o] | d[o + 1] << 8, text = (o) => String.fromCharCode(...d.subarray(o, o + 32)).replace(/\0.*$/s, '').trim();
  const load = u16(6), data = d.subarray(0x70);
  if (load < 0x400 || load >= 0x8000) throw new Error(`a load address of $${load.toString(16)} is not one a GBS file can have`);
  const rom = new Uint8Array(Math.max(0x8000, Math.ceil((load + data.length) / 0x4000) * 0x4000));
  rom.set(data, load);
  for (let v = 0x40; v <= 0x60; v += 8) if (v + 1 <= load) rom[v] = 0xD9;   // the interrupt vectors, if the code is not there: RETI
  return { version: d[3], songs: Math.max(1, d[4]), first: Math.max(1, d[5]), load, init: u16(8), play: u16(10), sp: u16(12),
    tma: d[14], tac: d[15], name: text(0x10), author: text(0x30), copyright: text(0x50), rom };
}

// ---------------------------------------------------------------- the sound chip

const GB_BASE = [0x00, 0x05, 0x0A, 0x0F];          // each channel's NRx0, from $FF10
const GB_READ_OR = [0x80, 0x3F, 0x00, 0xFF, 0xBF, 0xFF, 0x3F, 0x00, 0xFF, 0xBF, 0x7F, 0xFF, 0x9F, 0xFF, 0xBF,
  0xFF, 0xFF, 0x00, 0x00, 0xBF, 0x00, 0x00, 0x70, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

// The APU's registers ($FF10 + r) and what the frame sequencer does to them:
// write(r, value, cycle) in time order; snap() reads the channels as they
// stand and what happened since the last snap.
export class GbApu {
  constructor() {
    this.regs = new Uint8Array(0x30); this.power = true;
    this.ch = [0, 1, 2, 3].map(() => ({ on: false, len: 0, vol: 0, timer: 0, env: 0, freq: 0, trig: 0, stop: 0 }));
    this.shadow = 0; this.sweepTimer = 0; this.sweepOn = false;
    this.seqAt = GB_SEQ; this.step = 0;
    this.zombie = 0; this.waveWrites = 0;            // envelopes rewritten (with no trigger in the tick) and wave RAM written while sounding
    this.rewrote = [0, 0, 0, 0];
  }
  dac(i) { return i === 2 ? (this.regs[0x0A] & 0x80) !== 0 : (this.regs[GB_BASE[i] + 2] & 0xF8) !== 0; }
  advance(cyc) { while (this.seqAt <= cyc) { this.clock(); this.seqAt += GB_SEQ; } }
  // 512 Hz: lengths on even steps, the sweep on 2 and 6, envelopes on 7
  clock() {
    const s = this.step, r = this.regs;
    this.step = (s + 1) & 7;
    if (!this.power) return;
    if (!(s & 1)) this.ch.forEach((c, i) => {
      if (r[GB_BASE[i] + 4] & 0x40 && c.len > 0 && --c.len === 0 && c.on) { c.on = false; c.stop++; }
    });
    if (s === 2 || s === 6) {
      const p = (r[0] >> 4) & 7;
      if (--this.sweepTimer <= 0) {
        this.sweepTimer = p || 8;
        if (this.sweepOn && p && this.ch[0].on) {
          const nf = this.sweepNext();
          if (nf <= 2047 && r[0] & 7) {
            this.shadow = this.ch[0].freq = nf; r[3] = nf & 0xFF; r[4] = (r[4] & 0xF8) | nf >> 8;
            this.sweepNext();
          }
        }
      }
    }
    if (s === 7) for (const i of [0, 1, 3]) {
      const c = this.ch[i], n = c.env & 7;
      if (n && --c.timer <= 0) { c.timer = n; if (c.env & 8) { if (c.vol < 15) c.vol++; } else if (c.vol > 0) c.vol--; }
    }
  }
  sweepNext() {
    const d = this.shadow >> (this.regs[0] & 7), nf = this.regs[0] & 8 ? this.shadow - d : this.shadow + d;
    if (nf > 2047 && this.ch[0].on) { this.ch[0].on = false; this.ch[0].stop++; }
    return nf;
  }
  read(r) {
    if (r === 0x16) return (this.power ? 0x80 : 0) | 0x70 | this.ch.reduce((m, c, i) => m | (c.on ? 1 << i : 0), 0);
    return r >= 0x20 ? this.regs[r] : this.regs[r] | GB_READ_OR[r];
  }
  write(r, v, cyc) {
    this.advance(cyc);
    const regs = this.regs;
    if (r === 0x16) {
      if (!(v & 0x80) && this.power) { regs.fill(0, 0, 0x16); for (const c of this.ch) if (c.on) { c.on = false; c.stop++; } }
      if (v & 0x80 && !this.power) this.step = 0;
      this.power = (v & 0x80) !== 0;
      return;
    }
    if (r >= 0x20) { regs[r] = v; if (this.ch[2].on) this.waveWrites++; return; }
    if (!this.power || r > 0x15) return;
    regs[r] = v;
    const i = r < 0x05 ? 0 : r < 0x0A ? 1 : r < 0x0F ? 2 : r < 0x14 ? 3 : -1;
    if (i < 0) return;
    const k = r - GB_BASE[i], c = this.ch[i];
    if (k === 1) c.len = i === 2 ? 256 - v : 64 - (v & 63);
    if ((k === 2 || (i === 2 && k === 0)) && !this.dac(i) && c.on) { c.on = false; c.stop++; }
    if (k === 2 && i !== 2 && c.on) this.rewrote[i] = 1;
    if (i < 3 && (k === 3 || k === 4)) c.freq = (regs[GB_BASE[i] + 4] & 7) << 8 | regs[GB_BASE[i] + 3];
    if (k === 4 && v & 0x80) {                       // trigger
      if (!c.len) c.len = i === 2 ? 256 : 64;
      if (!this.dac(i)) return;
      const e = regs[GB_BASE[i] + 2];
      this.rewrote[i] = 0;
      c.on = true; c.trig++; c.env = i === 2 ? 0 : e; c.vol = e >> 4; c.timer = e & 7;
      if (i === 0) {
        const p = (regs[0] >> 4) & 7;
        this.shadow = c.freq; this.sweepTimer = p || 8; this.sweepOn = (regs[0] & 0x77) !== 0;
        if (regs[0] & 7) this.sweepNext();
      }
    }
  }
  // the channels now, and the triggers and stops since the last snap
  snap() {
    const r = this.regs, out = { power: this.power, pan: r[0x15], master: r[0x14], wave: Array.from(r.subarray(0x20, 0x30), (b) => b.toString(16).padStart(2, '0')).join(''),
      ch: this.ch.map((c, i) => ({ on: c.on, trig: c.trig, stop: c.stop, freq: c.freq, env: c.env, vol: i === 2 ? (r[0x0C] >> 5) & 3 : c.vol,
        duty: r[GB_BASE[i] + 1] >> 6, noise: r[0x12] })) };
    for (const c of this.ch) { c.trig = 0; c.stop = 0; }
    for (let i = 0; i < 4; i++) { this.zombie += this.rewrote[i]; this.rewrote[i] = 0; }
    return out;
  }
}

// ---------------------------------------------------------------- the machine

// A Game Boy as far as a GBS file needs one: the SM83, banked ROM, RAM, the
// timer, vblank, LY, and the APU. Every sound write goes to apu.write with its cycle.
export class GbMachine {
  constructor(rom, apu) {
    this.rom = rom; this.banks = rom.length >> 14; this.bank = 1; this.apu = apu;
    this.vram = new Uint8Array(0x2000); this.xram = new Uint8Array(0x2000); this.wram = new Uint8Array(0x2000);
    this.hram = new Uint8Array(0x80); this.io = new Uint8Array(0x80);
    this.cyc = 0; this.divAt = 0; this.tima = 0; this.tma = 0; this.tac = 0; this.timaAcc = 0; this.frameAcc = 0; this.sp0 = 0xFFFE;
    this.cpu = new Sm83((a) => this.read(a), (a, v) => this.write(a, v));
  }
  read(a) {
    if (a < 0x4000) return this.rom[a];
    if (a < 0x8000) return this.rom[this.bank * 0x4000 + a - 0x4000];
    if (a < 0xA000) return this.vram[a - 0x8000];
    if (a < 0xC000) return this.xram[a - 0xA000];
    if (a < 0xFE00) return this.wram[(a - 0xC000) & 0x1FFF];
    if (a < 0xFF00) return 0xFF;
    if (a === 0xFFFF) return this.cpu.ie;
    if (a >= 0xFF80) return this.hram[a - 0xFF80];
    const r = a & 0x7F;
    if (r === 0x04) return ((this.cyc - this.divAt) >> 8) & 0xFF;
    if (r === 0x05) return this.tima;
    if (r === 0x06) return this.tma;
    if (r === 0x07) return this.tac | 0xF8;
    if (r === 0x0F) return this.cpu.iflag | 0xE0;
    if (r >= 0x10 && r < 0x40) { this.apu.advance(this.cyc); return this.apu.read(r - 0x10); }
    if (r === 0x44) return Math.floor(this.frameAcc / 456);
    if (r === 0x00) return 0xFF;
    return this.io[r];
  }
  write(a, v) {
    if (a < 0x8000) {
      if (a >= 0x2000 && a < 0x4000) this.bank = Math.max(1, v % this.banks);
      return;
    }
    if (a < 0xA000) { this.vram[a - 0x8000] = v; return; }
    if (a < 0xC000) { this.xram[a - 0xA000] = v; return; }
    if (a < 0xFE00) { this.wram[(a - 0xC000) & 0x1FFF] = v; return; }
    if (a < 0xFF00) return;
    if (a === 0xFFFF) { this.cpu.ie = v; return; }
    if (a >= 0xFF80) { this.hram[a - 0xFF80] = v; return; }
    const r = a & 0x7F;
    if (r === 0x04) this.divAt = this.cyc;
    else if (r === 0x05) this.tima = v;
    else if (r === 0x06) this.tma = v;
    else if (r === 0x07) this.tac = v & 7;
    else if (r === 0x0F) this.cpu.iflag = v & 0x1F;
    else if (r >= 0x10 && r < 0x40) this.apu.write(r - 0x10, v, this.cyc);
    else this.io[r] = v;
  }
  tick(n) {
    this.cyc += n; this.frameAcc += n;
    if (this.frameAcc >= GB_FRAME) { this.frameAcc -= GB_FRAME; this.cpu.iflag |= 1; }
    if (this.tac & 4) {
      const p = GB_TIMER_DIV[this.tac & 3];
      this.timaAcc += n;
      if (this.timaAcc >= p) {
        const k = Math.floor(this.timaAcc / p);
        this.timaAcc -= k * p;
        let t = this.tima + k;
        if (t > 255) { this.cpu.iflag |= 4; t = this.tma + (t - 256) % (256 - this.tma); }
        this.tima = t;
      }
    }
  }
  toEvent() {
    let n = GB_FRAME - this.frameAcc;
    if (this.tac & 4) { const p = GB_TIMER_DIV[this.tac & 3]; n = Math.min(n, (256 - this.tima) * p - this.timaAcc); }
    return Math.max(4, n);
  }
  // Start a subroutine call (init or play): it returns to the sentinel, where the machine idles.
  call(addr, a = 0) {
    const cpu = this.cpu;
    cpu.sp = this.sp0; cpu.push(GB_SENTINEL);
    cpu.a = a & 0xFF; cpu.pc = addr; cpu.ime = false; cpu.halted = false;
  }
  idle() { return this.cpu.pc === GB_SENTINEL && !this.cpu.locked; }
  // Run until the cycle count reaches `until`.
  run(until) {
    const cpu = this.cpu;
    while (this.cyc < until) {
      const pending = cpu.ie & cpu.iflag & 0x1F;
      if (cpu.locked || (cpu.halted && !pending) || (cpu.pc === GB_SENTINEL && !(cpu.ime && pending))) {
        this.tick(Math.min(until - this.cyc, this.toEvent()));
        continue;
      }
      this.tick(cpu.step());
    }
  }
}

// ---------------------------------------------------------------- running the tune

// Run `tune` (readGbsFile) and record the APU tick by tick. options: song
// (1-based), seconds (a fixed length; else up to maxSeconds, stopping where
// it falls silent or starts repeating itself).
export function runGbs(tune, options = {}) {
  const song = Math.max(1, Math.min(tune.songs, options.song || tune.first));
  const apu = new GbApu(), gb = new GbMachine(tune.rom, apu);
  gb.sp0 = tune.sp; gb.cpu.rstBase = tune.load; gb.tma = tune.tma; gb.tac = tune.tac & 7;
  apu.write(0x16, 0x80, 0); apu.write(0x14, 0x77, 0); apu.write(0x15, 0xFF, 0);
  gb.call(tune.init, song - 1);
  const timed = (tune.tac & 4) !== 0, fast = tune.tac & 0x80 ? 1 : 0;
  const period = () => (timed ? Math.max(64, ((256 - gb.tma) * GB_TIMER_DIV[gb.tac & 3]) >> fast) : GB_FRAME);
  let cap = gb.cyc + GB_FRAME * 300;                 // init runs to its end first, within 5 s
  while (!gb.idle() && gb.cyc < cap && !gb.cpu.locked) gb.run(gb.cyc + GB_FRAME);
  const hz = GB_CLOCK / period();
  const fixed = options.seconds ? Math.round(options.seconds * hz) : 0;
  const limit = fixed || Math.round((options.maxSeconds || 600) * hz);
  const snaps = [], keys = [], keyIds = new Map(), audible = [];
  let end = null;
  for (let t = 0; t < limit; t++) {
    if (gb.idle()) gb.call(tune.play);
    gb.run(gb.cyc + period());
    apu.advance(gb.cyc);
    const s = apu.snap();
    snaps.push(s);
    // the music of the tick, for finding where it repeats (not where an envelope has got to: the frame sequencer runs on its own clock)
    const key = `${s.power}|${s.pan}|${s.master}|${s.wave}|` + s.ch.map((c, i) => `${c.trig},${c.on},${c.freq},${c.duty},${c.env},${i === 2 ? c.vol : ''},${c.noise}`).join('|');
    if (!keyIds.has(key)) keyIds.set(key, keyIds.size);
    keys.push(keyIds.get(key)); audible.push(gbAudible(s));
    if (gb.cpu.locked) break;
    if (!fixed && t > 0 && t % Math.round(30 * hz) === 0) { end = gbEnd(keys, audible, hz); if (end) break; }
  }
  if (!fixed && !end) end = gbEnd(keys, audible, hz);
  cap = snaps.length;
  let loopTick = -1;
  if (end && end.loop !== undefined) { loopTick = end.loop; cap = Math.min(cap, end.loop + end.length); }
  else if (end) cap = Math.min(cap, (end.silent !== undefined ? end.silent : end.held) + Math.round(SID_TAIL_S * hz));
  return { song, hz, timed, snaps, end, loopTick, last: cap, fixed, zombie: apu.zombie, waveWrites: apu.waveWrites,
    locked: gb.cpu.locked ? { op: gb.cpu.locked - 1, pc: gb.cpu.pc } : null };
}

// Whether anything can be heard: a channel on, its volume above 0, sent to a side.
export function gbAudible(s) {
  return s.power && s.ch.some((c, i) => c.on && (c.vol > 0 || (c.env & 8)) && (s.pan >> i & 0x11) !== 0);
}

// Where the tune ends, as sidEnd finds it for a SID tune: { loop, length }
// where it starts repeating itself for good, { held, length } where it ends
// holding a short repeat, or { silent } where it falls silent; null if none.
export function gbEnd(keys, audible, hz) {
  const n = keys.length, w = Math.round(SID_WINDOW_S * hz), quiet = Math.round(SID_SILENT_S * hz);
  const same = (a, b, len) => { for (let i = 0; i < len; i++) if (keys[a + i] !== keys[b + i]) return false; return true; };
  let silent = -1;
  for (let t = 1, run = 1; t < n; t++) {
    run = keys[t] === keys[t - 1] ? run + 1 : 1;
    if (run >= quiet && !audible[t]) { silent = t - quiet + 1; break; }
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

export const GB_DUTY_WIDTH = [57344, 49152, 32768, 16384];     // 12.5%, 25%, 50%, 75% high: the rest of the cycle low
export const GB_DUTY_NAMES = ['12.5%', '25%', '50%', '75%'];
const GB_OP = 20;

// The 7-bit LFSR's 127 steps: periodic noise as a wavetable.
export function gbPeriodicTable() {
  const steps = new Int16Array(127);
  let l = 0x7F;
  for (let k = 0; k < 127; k++) {
    const bit = (l ^ (l >> 1)) & 1;
    l = (l >> 1) | bit << 6;
    steps[k] = l & 1 ? -32767 : 32767;
  }
  return { kind: 'table', name: 'Periodic noise', steps };
}

// A channel in one tick (a snap): what sounds, its pitch, the instrument's bytes.
function gbSound(s, i, waveOf) {
  const c = s.ch[i], b = new Uint8Array(INSTRUMENT_SIZE), o = GB_OP;
  let kind, hz, name;
  if (i < 2) { kind = 'pulse'; hz = 131072 / (2048 - c.freq); name = `Pulse ${GB_DUTY_NAMES[c.duty]}`; }
  else if (i === 2) { kind = 'wave'; hz = 65536 / (2048 - c.freq); }
  else {
    const r = c.noise & 7, sh = c.noise >> 4, rate = 524288 / (r || 0.5) / 2 ** (sh + 1);
    kind = c.noise & 8 ? 'periodic' : 'noise'; hz = sh >= 14 ? 0 : kind === 'periodic' ? rate / 127 : rate;
    name = kind === 'periodic' ? 'Periodic noise' : 'Noise';
  }
  b[o + 1] = 2; b[80] = 7; b[82] = 255; b[o + 15] = msEnv(4);
  if (kind === 'wave') {
    const w = waveOf(s.wave);
    b[o] = WAVE_TABLE; setU32(b, o + 16, w); b[o + 3] = [0, 255, 128, 64][c.vol]; b[o + 14] = 255;
    name = `Wave ${w + 1}`;
  } else {
    b[o] = kind === 'pulse' ? 3 : kind === 'noise' ? 4 : WAVE_TABLE;
    if (kind === 'pulse') setField(b, o + 4, 'u16', GB_DUTY_WIDTH[c.duty]);
    if (kind === 'periodic') setU32(b, o + 16, waveOf(null));
    // the volume envelope: start volume, up or down a step each n/64 s
    const v0 = c.env >> 4, up = (c.env & 8) !== 0, n = c.env & 7;
    if (!n) { b[o + 3] = v0 * 17; b[o + 14] = 255; }
    else if (!up) { b[o + 3] = v0 * 17; b[o + 13] = msEnv(15 * n / 64 * 1000); b[o + 14] = 0; name += ', fading'; }
    else { b[o + 3] = 255; b[o + 12] = msEnv((15 - v0) * n / 64 * 1000); b[o + 14] = 255; name += ', rising'; }
  }
  return { kind, bytes: b, name, midi: hz > 0 ? 69 + 12 * Math.log2(hz / 440) : null, rising: (c.env & 8) !== 0 && (c.env & 7) !== 0 && c.env >> 4 > 0 };
}

// A recording (snaps, one a tick, from runGbs or a VGM log) as a song: best
// effort, or exact with options.exact. info: name, auth, desc, date.
// rec: hz, snaps, loopTick, last, zombie, waveWrites.
export function gbSong(info, rec, options = {}) {
  const { snaps, hz, loopTick, last } = rec;
  const { tpb, bpm } = sidTiming(hz);
  const song = { name: info.name || '', auth: info.auth || '', licn: '', desc: info.desc || '', date: info.date || '',
    bpm, tpb, channels: 4, voices: Array.from({ length: 16 }, (_, i) => i), instruments: [], waves: [], patterns: [], order: [],
    loop: -1, notes: [], ticksPerRow: 1, rowsPerBeat: 4 };
  const waveIds = new Map();
  const waveOf = (key) => {
    if (!waveIds.has(key)) {
      if (key === null) waveIds.set(key, song.waves.push(gbPeriodicTable()) - 1);
      else {
        const steps = new Int16Array(32);
        for (let k = 0; k < 32; k++) steps[k] = Math.round(parseInt(key[k], 16) * 65534 / 15 - 32767);
        waveIds.set(key, song.waves.push({ kind: 'table', name: `Game Boy wave ${waveIds.size + 1}`, steps }) - 1);
      }
    }
    return waveIds.get(key);
  };
  const instKey = new Map(), count = { rising: 0, noise: 0, restruck: 0, held: 0 };
  const instrument = (x) => {
    const key = x.bytes.join(',');
    if (!instKey.has(key)) { instKey.set(key, song.instruments.length); song.instruments.push({ name: x.name, bytes: x.bytes }); }
    return instKey.get(key);
  };
  const flat = [];
  for (let i = 0; i < 4; i++) {
    const events = new Map();
    const add = (t, op, ...args) => { if (!events.has(t)) events.set(t, []); events.get(t).push({ op, args: Uint8Array.from(args) }); };
    let inst = -1, eff = null, note = -1, bend = 0, held = false, vol = -1, pos = 0, offNext = false, kind = null, wave = -1, trigAt = -9;
    for (let t = 0; t < last; t++) {
      const s = snaps[t], c = s.ch[i], on = s.power && c.on;
      if (offNext) { add(t, CH.OFF); held = false; offNext = false; }
      const right = (s.pan >> i) & 1, left = (s.pan >> (i + 4)) & 1, l = (s.master >> 4) & 7, r = s.master & 7;
      const v = !s.power || !(left || right) ? 0 : Math.round(255 * Math.max(left ? l + 1 : 0, right ? r + 1 : 0) / 8);
      const p = left && right ? Math.round(127 * (r - l) / 8) : left ? -127 : right ? 127 : pos;
      if (v !== vol) { add(t, CH.VOLUME, v); vol = v; }
      if (p !== pos) { add(t, CH.POSITION, p & 0xFF, 0); pos = p; }
      if (!on && !c.trig) { if (held) { add(t, CH.OFF); held = false; } continue; }   // nothing sounds: no wave or pitch to read
      const x = gbSound(s, i, waveOf), w = x.kind === 'wave' ? waveOf(s.wave) : -1;
      const changed = held && on && (x.kind !== kind || w !== wave);    // a new wave or kind of noise while sounding: struck again
      // triggered again the very next tick, at the same pitch: a player's own envelope, one note with patches
      const again = c.trig > 0 && trigAt === t - 1 && held && on && !changed && x.midi !== null && Math.round(x.midi) === note;
      if (c.trig > 0) trigAt = t;
      if (again) count.held++;
      const strike = ((c.trig > 0 && (on || c.stop > 0)) || changed) && !again;
      if (changed && !c.trig) count.restruck++;
      if (strike) {
        if (held) add(t, CH.OFF);
        const k = instrument(x);
        if (k !== inst) { add(t, CH.INSTRUMENT, k); inst = k; eff = Uint8Array.from(song.instruments[k].bytes); }
        kind = x.kind; wave = w;
        if (x.rising) count.rising++;
        if (x.kind === 'noise') count.noise++;
      } else if (held && !on) { add(t, CH.OFF); held = false; }
      if (eff && !strike && held) for (let j = 0; j < INSTRUMENT_SIZE; j++) if (eff[j] !== x.bytes[j]) { add(t, CH.PATCH, j, x.bytes[j]); eff[j] = x.bytes[j]; }
      if (x.midi !== null) {
        if (strike) {
          note = Math.max(0, Math.min(127, Math.round(x.midi)));
          add(t, CH.NOTE, note); held = true; bend = 0;
          if (!on) offNext = true;                     // struck and ended within the tick
        }
        if (note >= 0 && held) {
          const cents = Math.max(-32768, Math.min(32767, Math.round((x.midi - note) * 100)));
          if (cents !== bend) { add(t, CH.BEND, cents & 0xFF, (cents >> 8) & 0xFF); bend = cents; }
        }
      }
    }
    flat.push({ events, loopTick, endTick: last });
  }
  const out = bestEffort(song, flat, !!options.exact);
  if (count.held) out.notes.push(`Notes triggered again on the next tick at the same pitch (a player's own envelope) play on, with patches: ${count.held} ticks.`);
  const waves = waveIds.size - (waveIds.has(null) ? 1 : 0);
  out.notes.push(`Channels 1-2 are the Game Boy's pulses, 3 its wave channel${waves ? ` (${waves} ${waves > 1 ? 'waves' : 'wave'})` : ''}, 4 its noise.`);
  out.lost = ['The song is rebuilt from what the music wrote to the Game Boy\'s sound chip: its notes, instruments and patterns are ' +
    'worked out from the sound, not read from the music data, so the patterns are not laid out as the composer wrote them.'];
  if (count.rising) out.lost.push(`Rising volume envelopes start from silence, not from their first volume (${count.rising} notes).`);
  if (rec.zombie) out.lost.push(`Volume changes made by rewriting a playing channel's envelope are not carried over (${rec.zombie} writes).`);
  if (count.restruck) out.lost.push(`A new wave or kind of noise while a note sounds strikes it again (${count.restruck} times).`);
  if (count.noise) out.lost.push(`White noise is the synth's own noise at the nearest pitch, not the Game Boy's 15-bit LFSR (${count.noise} notes).`);
  return out;
}

// A GBS file as a song. options: song (1-based), seconds, maxSeconds, exact.
export function readGbs(buf, options = {}) {
  const tune = readGbsFile(buf), rec = runGbs(tune, options), { hz, end, loopTick, last } = rec;
  const out = gbSong({ name: tune.name, auth: tune.author, desc: `Game Boy music${tune.copyright ? ', ' + tune.copyright : ''}` }, rec, options);
  const seconds = (n) => `${(n / hz).toFixed(1)} s`;
  out.notes.unshift(`A Game Boy GBS file, song ${rec.song} of ${tune.songs}, run on an emulated Game Boy at ${hz.toFixed(2)} ticks a second` +
    `${rec.timed ? ' (the timer)' : ' (vblank)'}.`,
  loopTick >= 0 ? `It repeats itself from ${seconds(loopTick)}: looped there, ${seconds(last - loopTick)} long.`
    : end && end.silent !== undefined ? `It falls silent at ${seconds(end.silent)}.`
      : end && end.held !== undefined ? `It ends at ${seconds(end.held)}, repeating ${seconds(end.length)} over and over from there: cut ${SID_TAIL_S} s later.`
        : `Cut at ${seconds(last)}${rec.fixed ? '' : ': it neither repeated itself nor fell silent before then'}.`);
  if (rec.locked) out.lost.push(`The music ran into an opcode the Game Boy does not have ($${rec.locked.op.toString(16).toUpperCase()} at ` +
    `$${rec.locked.pc.toString(16).toUpperCase().padStart(4, '0')}), which locks it up; the song ends there.`);
  return out;
}
