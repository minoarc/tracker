// SPDX-License-Identifier: GPL-3.0-only
// NES music: NSF and NSFe tunes run on an emulated 2A03, and VGM logs of the
// NES APU (vgm.js hands them here), what reaches the APU's registers turned
// into a song.
//
// An NSF is a program, like a SID tune (sid.js): its init routine is called
// once and its play routine every frame, on the 6502 of c64.js without
// decimal mode (the 2A03 has none), with the NSF memory map: 2 KB of RAM,
// the APU at $4000-$4017, 4 KB banks switched at $5FF8-$5FFF, RAM at
// $6000-$7FFF and the tune's ROM from $8000. The APU itself is emulated as
// far as the music needs: length counters, envelopes, sweeps, the
// triangle's linear counter and the DMC's sample fetches, on the frame
// sequencer's clock. Each tick (a play call) the channels are read as they
// stand: pulse 1, pulse 2, triangle and noise each a song channel, a channel
// starting to sound (or its envelope restarted, or a new pitch that holds)
// strikes a note at the nearest pitch, pitch changes while it sounds are
// bends (sweeps included), and each distinct sound (duty, envelope, noise
// mode) is an instrument, with duty changes during a note as patches. The
// DMC's 1-bit delta samples are rendered to PCM, equal ones shared, on a
// fifth channel, with samples written straight to its level ($4011).
// Not carried over: expansion chips (VRC6, VRC7, FDS, MMC5, N163, Sunsoft
// 5B), the APU's non-linear mix, the DMC's effect on the others' volume.

import { CH, INSTRUMENT_SIZE, msEnv, setField } from './format.js';
import { WAVE_SAMPLE, setU32 } from './waves.js';
import { bestEffort } from './song.js';
import { OP_SAMPLE_NEAREST } from './mod.js';
import { CPU_D, Cpu6510 } from './c64.js';
import { SID_TAIL_S, sidEnd, sidTiming } from './sid.js';

export const NES_NTSC = { clock: 1789773, quarter: 7457, speed: 16639 };   // CPU Hz, cycles a frame-sequencer step, µs a frame
export const NES_PAL = { clock: 1662607, quarter: 8313, speed: 19997 };
export const NES_LENGTHS = [10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14, 12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30];
export const NES_NOISE_NTSC = [4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068];
export const NES_NOISE_PAL = [4, 8, 14, 30, 60, 88, 118, 148, 188, 236, 354, 472, 708, 944, 1890, 3778];
export const NES_DMC_NTSC = [428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54];
export const NES_DMC_PAL = [398, 354, 316, 298, 276, 236, 210, 198, 176, 148, 132, 118, 98, 78, 66, 50];
export const NES_DUTY_WIDTH = [8192, 16384, 32768, 49152];   // 12.5, 25, 50, 75 %
export const NES_EXPANSIONS = ['VRC6', 'VRC7', 'FDS', 'MMC5', 'Namco 163', 'Sunsoft 5B'];
export const NES_MIX = [0.4, 0.4, 0.6, 0.45];          // pulse, pulse, triangle, noise at full volume
export const NES_HOLD = 3;                             // ticks a new pitch must hold to be a new note
export const NES_RISE = 4;                             // a constant volume rising this much in a tick strikes again
export const NES_RAW_WRITES = 8;                       // $4011 writes in a tick that count as sample playback
export const NES_RAW_RATE = 16000;
export const NES_SENTINEL = 0x5FF0;                    // init and play return here; the machine idles
const nesGain = (g) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, g))));

// The 2A03: a 6502 whose decimal flag does nothing.
export class NesCpu extends Cpu6510 {
  adc(v) { const d = this.p & CPU_D; this.p &= ~CPU_D; super.adc(v); this.p |= d; }
  sbc(v) { const d = this.p & CPU_D; this.p &= ~CPU_D; super.sbc(v); this.p |= d; }
}

// ---------------------------------------------------------------- the APU

// The APU's channels on the frame sequencer's clock, recorded tick by tick.
// fetch(address): a byte the DMC reads. tick(cycle) ends a tick.
export class NesApu {
  constructor({ pal = false, fetch = () => 0 } = {}) {
    this.timing = pal ? NES_PAL : NES_NTSC; this.pal = pal; this.fetch = fetch;
    this.noiseTable = pal ? NES_NOISE_PAL : NES_NOISE_NTSC; this.dmcTable = pal ? NES_DMC_PAL : NES_DMC_NTSC;
    this.reg = new Uint8Array(0x18);
    this.ch = [0, 1, 2, 3].map(() => ({ len: 0, period: 0, start: false, decay: 0, div: 0, sweepDiv: 0, sweepReload: false, linear: 0, linReload: false, restart: 0 }));
    this.enabled = 0; this.mode5 = false; this.seq = 0; this.seqAt = 0; this.cyc = 0;
    this.dmc = { level: 0, end: 0, loop: false };
    this.snaps = []; this.dmcEvents = []; this.rawAt = []; this.rawVal = []; this.rawCount = [0]; this.starts = [0];
  }
  // Run the frame sequencer up to `cyc`.
  advance(cyc) {
    const q = this.timing.quarter;
    while (this.seqAt + q <= cyc) {
      this.seqAt += q;
      const steps = this.mode5 ? 5 : 4, s = this.seq % steps;
      this.seq = (this.seq + 1) % steps;
      if (this.mode5 && s === 3) continue;             // the 5-step sequence's empty step
      this.quarter();
      if (s === 1 || s === steps - 1) this.half();
    }
    this.cyc = Math.max(this.cyc, cyc);
  }
  quarter() {
    for (const k of [0, 1, 3]) {
      const c = this.ch[k], r = this.reg[4 * k];
      if (c.start) { c.start = false; c.decay = 15; c.div = r & 15; }
      else if (c.div) c.div--;
      else { c.div = r & 15; if (c.decay) c.decay--; else if (r & 0x20) c.decay = 15; }
    }
    const t = this.ch[2];
    if (t.linReload) t.linear = this.reg[8] & 0x7F; else if (t.linear) t.linear--;
    if (!(this.reg[8] & 0x80)) t.linReload = false;
  }
  half() {
    for (let k = 0; k < 4; k++) {
      const c = this.ch[k], halt = k === 2 ? this.reg[8] & 0x80 : this.reg[4 * k] & 0x20;
      if (!halt && c.len) c.len--;
    }
    for (const k of [0, 1]) {
      const c = this.ch[k], r = this.reg[4 * k + 1], target = this.sweepTarget(k);
      if (!c.sweepDiv && r & 0x80 && r & 7 && c.period >= 8 && target <= 0x7FF) c.period = target;
      if (!c.sweepDiv || c.sweepReload) { c.sweepDiv = (r >> 4) & 7; c.sweepReload = false; } else c.sweepDiv--;
    }
  }
  sweepTarget(k) {
    const c = this.ch[k], r = this.reg[4 * k + 1], change = c.period >> (r & 7);
    return r & 8 ? c.period - change - (k === 0 ? 1 : 0) : c.period + change;
  }
  dmcPeriod() { return this.dmcTable[this.reg[0x10] & 15]; }
  dmcPlaying(cyc) { return this.dmc.loop || cyc < this.dmc.end; }
  read4015(cyc) {
    this.advance(cyc);
    let v = 0;
    for (let k = 0; k < 4; k++) if (this.ch[k].len) v |= 1 << k;
    return v | (this.dmcPlaying(cyc) ? 0x10 : 0);
  }
  write(r, v, cyc) {
    this.advance(cyc);
    if (r >= 0x18) return;
    this.reg[r] = v;
    const k = r >> 2, c = this.ch[k];
    if (r < 0x10 && (r & 3) === 3) {                   // length and period high: the length reloads, the envelope restarts
      if (this.enabled >> k & 1) c.len = NES_LENGTHS[v >> 3];
      if (k < 2) c.period = (c.period & 0xFF) | (v & 7) << 8;
      else if (k === 2) { c.period = (c.period & 0xFF) | (v & 7) << 8; c.linReload = true; }
      c.start = true; c.restart++;
    } else if (r < 0x0C && (r & 3) === 2) c.period = (c.period & 0x700) | v;
    else if (r < 8 && (r & 3) === 1) c.sweepReload = true;
    else if (r === 0x11) { this.dmc.level = v & 0x7F; this.rawAt.push(cyc); this.rawVal.push(v & 0x7F); this.rawCount[this.rawCount.length - 1]++; }
    else if (r === 0x15) {
      this.enabled = v & 0x1F;
      for (let i = 0; i < 4; i++) if (!(v >> i & 1)) this.ch[i].len = 0;
      const playing = this.dmcPlaying(cyc);
      if (!(v & 0x10) && playing) { this.dmc.end = cyc; this.dmc.loop = false; this.dmcEvents.push({ tick: this.snaps.length, stop: true }); }
      else if (v & 0x10 && !playing) this.dmcStart(cyc);
    } else if (r === 0x17) { this.mode5 = (v & 0x80) !== 0; this.seq = 0; this.seqAt = cyc; if (this.mode5) { this.quarter(); this.half(); } }
  }
  // A DMC sample starts: its bytes read now, its 1-bit deltas rendered from the current level.
  dmcStart(cyc) {
    const addr = 0xC000 | this.reg[0x12] << 6, len = this.reg[0x13] * 16 + 1, period = this.dmcPeriod(), loop = (this.reg[0x10] & 0x40) !== 0;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = this.fetch(0x8000 | ((addr + i) & 0x7FFF));
    let level = this.dmc.level;
    const out = new Uint8Array(len * 8);
    for (let i = 0; i < len * 8; i++) {
      if (bytes[i >> 3] >> (i & 7) & 1) { if (level <= 125) level += 2; } else if (level >= 2) level -= 2;
      out[i] = level;
    }
    if (!loop) this.dmc.level = level;
    this.dmc.end = cyc + len * 8 * period; this.dmc.loop = loop;
    this.dmcEvents.push({ tick: this.snaps.length, addr, len, period, loop, levels: out, key: `${addr},${len},${period},${loop ? 1 : 0},${bytes.join('')}` });
  }
  // The channels as they stand at the end of a tick (an envelope or linear counter about to restart counted as restarted).
  tick(cyc) {
    this.advance(cyc);
    const r = this.reg, s = [];
    for (let k = 0; k < 4; k++) {
      const c = this.ch[k], cv = k === 2 || (r[4 * k] & 0x10) !== 0, vol = k === 2 ? 15 : cv ? r[4 * k] & 15 : c.start ? 15 : c.decay;
      let on = (this.enabled >> k & 1) === 1 && c.len > 0 && vol > 0, period = c.period;
      if (k < 2) on = on && period >= 8 && this.sweepTarget(k) <= 0x7FF;
      if (k === 2) on = on && (c.linReload ? r[8] & 0x7F : c.linear) > 0 && period >= 2;
      if (k === 3) period = r[0x0E] & 15;
      s.push({ on, period, vol, cv, duty: r[4 * k] >> 6, env: r[4 * k] & 15, loop: (r[4 * k] & 0x20) !== 0, short: k === 3 && (r[0x0E] & 0x80) !== 0, restart: c.restart });
      c.restart = 0;
    }
    this.snaps.push(s); this.starts.push(cyc); this.rawCount.push(0);
  }
}

// ---------------------------------------------------------------- NSF and NSFe

export const isNsf = (b) => b.length >= 0x80 && String.fromCharCode(b[0], b[1], b[2], b[3], b[4]) === 'NESM\x1A';
export const isNsfe = (b) => b.length >= 8 && String.fromCharCode(b[0], b[1], b[2], b[3]) === 'NSFE';

// The header (little-endian) and the tune's bytes, from an NSF or an NSFe.
export function readNsfFile(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf), u16 = (o) => d[o] | d[o + 1] << 8;
  const text = (o, n) => String.fromCharCode(...d.subarray(o, o + n)).replace(/\0.*$/s, '').trim();
  if (isNsf(d)) {
    const banks = Array.from(d.subarray(0x70, 0x78)), size = d[0x7D] | d[0x7E] << 8 | d[0x7F] << 16;
    const flags = d[0x7A], pal = (flags & 3) === 1;
    return { format: 'NSF', load: u16(8), init: u16(0x0A), play: u16(0x0C), songs: Math.max(1, d[6]), start: Math.max(1, d[7]),
      name: text(0x0E, 32), author: text(0x2E, 32), copyright: text(0x4E, 32), pal, dual: (flags & 2) !== 0,
      speed: (pal ? u16(0x78) : u16(0x6E)) || (pal ? NES_PAL : NES_NTSC).speed, banks: banks.some(Boolean) ? banks : null,
      chips: d[0x7B], data: d.subarray(0x80, d[5] >= 2 && size ? 0x80 + size : d.length), titles: [], times: [] };
  }
  if (!isNsfe(d)) throw new Error('not an NSF or NSFe file');
  const t = { format: 'NSFe', songs: 1, start: 1, name: '', author: '', copyright: '', speed: 0, banks: null, chips: 0, titles: [], times: [] };
  const strings = (b) => { const out = []; let s = ''; for (const c of b) if (c) s += String.fromCharCode(c); else { out.push(s.trim()); s = ''; } return out; };
  for (let o = 4; o + 8 <= d.length;) {
    const len = (d[o] | d[o + 1] << 8 | d[o + 2] << 16 | d[o + 3] << 24) >>> 0, id = String.fromCharCode(...d.subarray(o + 4, o + 8));
    const c = d.subarray(o + 8, Math.min(d.length, o + 8 + len)), dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
    if (id === 'NEND') break;
    if (id === 'INFO') {
      Object.assign(t, { load: dv.getUint16(0, true), init: dv.getUint16(2, true), play: dv.getUint16(4, true), pal: (c[6] & 3) === 1, dual: (c[6] & 2) !== 0, chips: c[7] });
      if (c.length > 8) t.songs = Math.max(1, c[8]);
      if (c.length > 9) t.start = c[9] + 1;
    } else if (id === 'DATA') t.data = c;
    else if (id === 'BANK') { t.banks = Array.from({ length: 8 }, (_, i) => c[i] || 0); }
    else if (id === 'RATE') t.speed = (t.pal && c.length >= 4 ? dv.getUint16(2, true) : dv.getUint16(0, true));
    else if (id === 'auth') [t.name = '', t.author = '', t.copyright = ''] = strings(c);
    else if (id === 'tlbl') t.titles = strings(c);
    else if (id === 'time') for (let i = 0; i + 4 <= c.length; i += 4) t.times.push(dv.getInt32(i, true));
    o += 8 + len;
  }
  if (!t.data || t.init === undefined) throw new Error('an NSFe without INFO or DATA');
  t.speed = t.speed || (t.pal ? NES_PAL : NES_NTSC).speed;
  return t;
}

// Run `tune` (readNsfFile) and record the APU tick by tick. options: song
// (1-based), seconds (a fixed length; else up to maxSeconds, stopping where
// it falls silent or starts repeating itself).
export function runNsf(tune, options = {}) {
  const song = Math.max(1, Math.min(tune.songs, options.song || tune.start)), { clock } = tune.pal ? NES_PAL : NES_NTSC;
  const ram = new Uint8Array(0x800), wram = new Uint8Array(0x2000), exram = new Uint8Array(0x400), fds = (tune.chips & 4) !== 0;
  // the ROM: 4 KB pages, the data placed at its load address's offset in the first (banked), or at the load address
  const rom = new Uint8Array(tune.banks ? Math.max(0x1000, Math.ceil(((tune.load & 0xFFF) + tune.data.length) / 0x1000) * 0x1000) : 0x8000);
  if (tune.banks) rom.set(tune.data, tune.load & 0xFFF);
  else for (let i = 0, a = tune.load; i < tune.data.length && a < 0x10000; i++, a++) if (a >= 0x8000) rom[a - 0x8000] = tune.data[i]; else if (a >= 0x6000) wram[a - 0x6000] = tune.data[i];
  const pages = rom.length >> 12, bank = (tune.banks || [0, 1, 2, 3, 4, 5, 6, 7]).slice(), mul = [0, 0];
  const romAt = (a) => rom[((bank[(a >> 12) - 8] % pages) << 12) | (a & 0xFFF)];
  let cyc = 0, vblank = -1;
  const ppuFrame = tune.pal ? 33247 : 29781, apu = new NesApu({ pal: tune.pal, fetch: (a) => romAt(a) });
  const read = (a) => {
    if (a < 0x2000) return ram[a & 0x7FF];
    if (a < 0x4000) {                                // the PPU: its vertical blank flag, set once a frame, for players that wait on it
      if ((a & 7) !== 2 || Math.floor(cyc / ppuFrame) <= vblank) return 0;
      vblank = Math.floor(cyc / ppuFrame); return 0x80;
    }
    if (a === 0x4015) return apu.read4015(cyc);
    if (a === 0x5205) return (mul[0] * mul[1]) & 0xFF;  // the MMC5's multiplier
    if (a === 0x5206) return (mul[0] * mul[1]) >> 8;
    if (a >= 0x5C00 && a < 0x5FF6) return exram[a - 0x5C00];
    if (a < 0x6000) return a >= 0x5FF8 ? bank[a - 0x5FF8] : 0;
    if (a < 0x8000) return wram[a - 0x6000];
    return romAt(a);
  };
  const write = (a, v) => {
    if (a < 0x2000) ram[a & 0x7FF] = v;
    else if (a >= 0x4000 && a < 0x4018) apu.write(a - 0x4000, v, cyc);
    else if (a === 0x5205 || a === 0x5206) mul[a - 0x5205] = v;
    else if (a >= 0x5C00 && a < 0x5FF6) exram[a - 0x5C00] = v;
    else if (a >= 0x5FF8 && a < 0x6000) bank[a - 0x5FF8] = v;
    else if (a >= 0x6000 && a < 0x8000) wram[a - 0x6000] = v;
    else if (fds && a >= 0x8000 && a < 0xE000) rom[((bank[(a >> 12) - 8] % pages) << 12) | (a & 0xFFF)] = v;
  };
  const cpu = new NesCpu(read, write);
  const call = (addr, a, x) => {
    const ret = (NES_SENTINEL - 1) & 0xFFFF;
    cpu.s = 0xFF; cpu.push(ret >> 8); cpu.push(ret);
    cpu.a = a & 0xFF; cpu.x = x; cpu.y = 0; cpu.p = 0x24; cpu.pc = addr;
  };
  const run = (until) => {
    while (cyc < until && cpu.pc !== NES_SENTINEL && !cpu.jammed) cyc += cpu.step();
    if (cyc < until) cyc = until;
  };
  for (let r = 0; r < 0x14; r++) apu.write(r, 0, 0);
  apu.write(0x15, 0x0F, 0); apu.write(0x17, 0x40, 0);
  call(tune.init, song - 1, tune.pal ? 1 : 0);
  run(5 * clock);                                    // init returns (some unpack themselves first): within 5 s
  apu.starts[0] = cyc;
  const base = cyc, period = tune.speed * clock / 1e6, hz = 1e6 / tune.speed;
  const time = tune.times[song - 1] > 0 ? tune.times[song - 1] / 1000 : 0;
  const fixed = options.seconds ? Math.round(options.seconds * hz) : 0;
  const limit = fixed || Math.round(Math.min(options.maxSeconds || 600, time ? time + 30 : Infinity) * hz);
  const keyIds = new Map(), keys = [], gates = [];
  let end = null, ev = 0;
  for (let t = 0; t < limit; t++) {
    if (cpu.pc === NES_SENTINEL) call(tune.play, 0, 0);
    run(base + Math.round((t + 1) * period));
    apu.tick(cyc);
    const s = apu.snaps[t], g = new Uint8Array(50);
    s.forEach((c, k) => { g[25 * (k >> 1) + 7 * (k & 1) + 4] = c.on ? 1 : 0; });
    g[18] = apu.dmcPlaying(cyc) || apu.rawCount[t] >= NES_RAW_WRITES ? 1 : 0;
    gates.push(g);
    // the music of the tick, for finding where it repeats: not an envelope's level (the frame sequencer drifts against the ticks)
    let dmc = '';
    for (; ev < apu.dmcEvents.length; ev++) dmc += apu.dmcEvents[ev].stop ? 's' : apu.dmcEvents[ev].key.length + '.';
    const key = s.map((c) => (c.on ? `${c.period},${c.cv ? c.vol : 'e'},${c.duty},${c.short ? 1 : 0},${c.restart ? 1 : 0}` : '-')).join('|') + '|' + dmc + '|' + (apu.rawCount[t] >= NES_RAW_WRITES ? 'r' : '');
    if (!keyIds.has(key)) keyIds.set(key, keyIds.size);
    keys.push(keyIds.get(key));
    if (cpu.jammed) break;
    if (!fixed && t > 0 && t % Math.round(30 * hz) === 0) { end = sidEnd(keys, gates, hz, 2); if (end) break; }
  }
  if (!fixed && !end) end = sidEnd(keys, gates, hz, 2);
  let last = apu.snaps.length, loop = -1;
  if (end && end.loop !== undefined) { loop = end.loop; last = Math.min(last, end.loop + end.length); }
  else if (end) last = Math.min(last, (end.silent !== undefined ? end.silent : end.held) + Math.round(SID_TAIL_S * hz));
  return { song, hz, clock, apu, loop, last, end, fixed, jammed: cpu.jammed ? cpu.pc : -1 };
}

// ---------------------------------------------------------------- VGM logs of the NES APU

// The NES APU's clock in a VGM header (0 if none).
export const nesVgmClock = (v) => (v.version >= 0x161 && v.headerEnd >= 0x88 ? (v.data[0x84] | v.data[0x85] << 8 | v.data[0x86] << 16 | (v.data[0x87] & 0x3F) << 24) >>> 0 : 0);

// A VGM log's NES APU writes (command 0xB4) and RAM (data blocks of type
// 0xC2, the DMC's samples) through the same APU, tick by tick. cmdLen(data,
// offset): a command's length (vgm.js's).
export function runNesVgm(v, cmdLen, options = {}) {
  const d = v.data, clock = nesVgmClock(v), hz = v.rate > 0 && v.rate < 1000 ? v.rate : 60, tickLen = 44100 / hz;
  const total = options.seconds ? Math.round(options.seconds * 44100) : v.total;
  const mem = new Uint8Array(0x10000), apu = new NesApu({ pal: clock < 1700000, fetch: (a) => mem[a] });
  const cycOf = (time) => Math.round(time * clock / 44100);
  // a tick ends in the quietest part of the frame, from where the writes fall in it (as vgmPhase)
  const bins = new Float64Array(64), walk = (each) => {
    let o = v.headerEnd, time = 0;
    while (o < d.length) {
      const c = d[o], len = cmdLen(d, o);
      if (!len || c === 0x66) break;
      if (each(c, o, time, len) === false) break;
      if (c === 0x61) time += d[o + 1] | d[o + 2] << 8;
      else if (c === 0x62) time += 735;
      else if (c === 0x63) time += 882;
      else if (c >= 0x70 && c <= 0x7F) time += c - 0x6F;
      else if (c >= 0x80 && c <= 0x8F) time += c & 15;
      o += len;
    }
    return time;
  };
  walk((c, o, time) => { if (c === 0xB4) bins[Math.floor((time % tickLen) / tickLen * 64) % 64]++; });
  let best = 0, least = Infinity;
  for (let k = 0; k < 64; k++) { let n = 0; for (let j = -4; j <= 4; j++) n += bins[(k + j + 64) % 64]; if (n < least - 1e-9) { least = n; best = k; } }
  const off = (best + 0.5) / 64 * tickLen;
  let loopTime = -1, other = 0, fds = 0;
  const flush = (time) => { while (off + apu.snaps.length * tickLen <= Math.min(time, total)) apu.tick(cycOf(off + apu.snaps.length * tickLen)); };
  const end = walk((c, o, time, len) => {
    if (time >= total) return false;
    if (o === v.loopOffset) loopTime = time;
    flush(time);
    if (c === 0xB4) {
      const r = d[o + 1];
      if (r & 0x80) other++;
      else if (r < 0x18) apu.write(r, d[o + 2], cycOf(time));
      else if (r >= 0x20) fds++;
    } else if (c === 0x67 && d[o + 2] === 0xC2) mem.set(d.subarray(o + 9, o + len).subarray(0, 0x10000 - (d[o + 7] | d[o + 8] << 8)), d[o + 7] | d[o + 8] << 8);
  });
  flush(Math.min(total, end) + tickLen);
  const tickOf = (x) => (x < off ? 0 : Math.floor((x - off) / tickLen) + 1);
  const loop = !options.seconds && v.loopOffset && loopTime >= 0 && loopTime < end ? tickOf(loopTime) : -1;
  return { song: 1, hz, clock, apu, loop, last: apu.snaps.length, fixed: !!options.seconds, jammed: -1, fds, dual: other };
}

// ---------------------------------------------------------------- the song

export const NES_NAMES = ['Pulse 1', 'Pulse 2', 'Triangle', 'Noise'];

// One channel's sound in a tick: the instrument's bytes, the pitch, the volume.
function nesSound(s, k, apu) {
  const { clock, quarter } = apu.timing, b = new Uint8Array(INSTRUMENT_SIZE), o = 20;
  b[o] = k === 2 ? 1 : k === 3 && !s.short ? 4 : 3; b[o + 1] = 2; b[o + 3] = 255;
  setField(b, o + 4, 'u16', k < 2 ? NES_DUTY_WIDTH[s.duty] : k === 3 && s.short ? 61440 : 0);
  if (s.cv) { b[o + 13] = 0; b[o + 14] = 255; }
  else { b[o + 13] = msEnv(16 * (s.env + 1) * quarter / clock * 1000); b[o + 14] = s.loop ? 128 : 0; }
  b[o + 15] = msEnv(2.4); b[80] = 7; b[82] = 255;
  let midi;
  if (k < 3) midi = 69 + 12 * Math.log2(clock / ((k === 2 ? 32 : 16) * (s.period + 1)) / 440);
  else {
    // a 16th of the shift rate, so the 16 periods spread over the notes; the short mode's 93 steps a tone
    const rate = clock / apu.noiseTable[s.period];
    midi = 69 + 12 * Math.log2(rate / (s.short ? 93 : 16) / 440);
  }
  const name = (k < 2 ? `Pulse ${[12.5, 25, 50, 75][s.duty]}%` : k === 2 ? 'Triangle' : s.short ? 'Noise (short)' : 'Noise') +
    (s.cv ? '' : s.loop ? ' (looped envelope)' : ' (envelope)');
  return { bytes: b, midi, name, volume: nesGain(NES_MIX[k] * (s.cv ? s.vol : 15) / 15) };
}

// The recording (runNsf, runNesVgm) as a song: best effort, or exact with
// options.exact. meta: name, auth, desc, what (the first notice), lost (more lost lines).
export function nesSong(meta, rec, options = {}) {
  const { apu, hz, loop, last } = rec, snaps = apu.snaps;
  const { tpb, bpm } = sidTiming(hz);
  const song = { name: meta.name || '', auth: meta.auth || '', licn: '', desc: meta.desc || '', date: '',
    bpm, tpb, channels: 4, voices: Array.from({ length: 16 }, (_, i) => i), instruments: [], waves: [], patterns: [], order: [],
    loop: -1, notes: [], ticksPerRow: 1, rowsPerBeat: 4 };
  const instKey = new Map();
  const instrument = (bytes, name) => {
    const key = bytes.join(',');
    if (!instKey.has(key)) { instKey.set(key, song.instruments.length); song.instruments.push({ name, bytes }); }
    return instKey.get(key);
  };
  const flat = [];
  for (let k = 0; k < 4; k++) {
    const events = new Map(), add = (t, op, ...args) => { if (!events.has(t)) events.set(t, []); events.get(t).push({ op, args: Uint8Array.from(args) }); };
    let inst = -1, eff = null, note = -1, bend = 0, held = false, vol = -1, prev = null;
    for (let t = 0; t < last; t++) {
      const s = snaps[t][k], x = nesSound(s, k, apu);
      // a jump in pitch is a new note when it holds (NES_HOLD ticks); quicker steps are an arpeggio, a trill or a sweep: bends
      let jump = held && prev && Math.abs(x.midi - prev.midi) >= 0.6;
      for (let j = 1; jump && j < NES_HOLD && t + j < last; j++) {
        const n = snaps[t + j][k];
        jump = n.on && Math.abs(nesSound(n, k, apu).midi - x.midi) < 0.6;
      }
      const strike = s.on && (!held || jump || (!s.cv && s.restart > 0) || (s.cv && k !== 2 && prev && s.vol - prev.vol >= NES_RISE));
      if (s.on && x.volume !== vol) { add(t, CH.VOLUME, x.volume); vol = x.volume; }
      if (strike) {
        if (held) add(t, CH.OFF);
        const i = instrument(x.bytes, x.name);
        if (i !== inst) { add(t, CH.INSTRUMENT, i); inst = i; eff = Uint8Array.from(song.instruments[i].bytes); }
        note = Math.max(0, Math.min(127, Math.round(x.midi))); add(t, CH.NOTE, note); held = true; bend = 0;
      } else if (held && !s.on) { add(t, CH.OFF); held = false; }
      else if (held) for (let i = 0; i < INSTRUMENT_SIZE; i++) if (eff[i] !== x.bytes[i]) { add(t, CH.PATCH, i, x.bytes[i]); eff[i] = x.bytes[i]; }
      if (held) {
        const c = Math.max(-32768, Math.min(32767, Math.round((x.midi - note) * 100)));
        if (c !== bend) { add(t, CH.BEND, c & 0xFF, (c >> 8) & 0xFF); bend = c; }
      }
      prev = s.on ? { midi: x.midi, vol: s.vol } : null;
    }
    flat.push({ events, loopTick: loop, endTick: last });
  }
  // the DMC's samples and samples written to its level, on channel 5
  const hits = nesSamples(rec);
  if (hits.length) {
    const events = new Map(), keyOf = new Map();
    events.set(0, [{ op: CH.VOLUME, args: Uint8Array.of(nesGain(0.8)) }]);
    let inst = -1;
    for (const h of hits) {
      const cmds = events.get(h.tick) || [];
      events.set(h.tick, cmds);
      if (h.stop) { cmds.push({ op: CH.OFF, args: new Uint8Array(0) }); continue; }
      if (!keyOf.has(h.key)) {
        keyOf.set(h.key, song.instruments.length);
        const name = `${h.raw ? 'PCM' : 'DMC'} ${keyOf.size}`;
        const w = song.waves.push({ kind: 'sample', name, frames: h.pcm.length, loopStart: 0, loopLength: h.loop ? h.pcm.length : 0,
          rate: h.rate, root: 60, format: 1, data: h.pcm }) - 1;
        const b = new Uint8Array(INSTRUMENT_SIZE), o = 60;
        b[o] = WAVE_SAMPLE; b[o + 1] = 2; b[o + 3] = 255; b[o + 6] = OP_SAMPLE_NEAREST; b[o + 14] = 255; b[o + 15] = 32;
        setU32(b, o + 16, w); b[80] = 7; b[82] = 255;
        song.instruments.push({ name, bytes: b });
      }
      const i = keyOf.get(h.key);
      if (i !== inst) { cmds.push({ op: CH.INSTRUMENT, args: Uint8Array.of(i) }); inst = i; }
      cmds.push({ op: CH.NOTE, args: Uint8Array.of(60) });
    }
    flat.push({ events, loopTick: loop, endTick: last });
    song.channels = 5;
  }
  const out = bestEffort(song, flat, !!options.exact);
  const sec = (n) => `${(n / hz).toFixed(1)} s`, end = rec.end;
  out.notes.unshift(meta.what, loop >= 0 ? `It ${rec.end ? 'repeats itself' : 'loops'} from ${sec(loop)}: looped there, ${sec(last - loop)} long.`
    : end && end.silent !== undefined ? `It falls silent at ${sec(end.silent)}.`
      : end && end.held !== undefined ? `It ends at ${sec(end.held)}, repeating ${sec(end.length)} over and over from there: cut ${SID_TAIL_S} s later.`
        : `Cut at ${sec(last)}${rec.fixed ? '' : ': it neither repeated itself nor fell silent before then'}.`);
  const dmc = hits.filter((h) => !h.stop);
  out.notes.push('Channels 1-4 are pulse 1, pulse 2, the triangle and the noise' +
    (dmc.length ? `, 5 the DMC: ${dmc.length} samples, ${new Set(dmc.map((h) => h.key)).size} different.` : '.'));
  out.lost = ['The song is rebuilt from what the tune wrote to the NES APU: its notes, instruments and patterns are worked out ' +
    'from the sound, not read from the tune, so the patterns are not laid out as the composer wrote them.', ...(meta.lost || [])];
  if (rec.jammed >= 0) out.lost.push(`The tune stopped the processor (a JAM opcode at $${rec.jammed.toString(16).toUpperCase().padStart(4, '0')}); the song ends there.`);
  return out;
}

// The DMC's samples (each start a hit, its levels as 8-bit PCM at the DMC's
// rate, equal ones shared; a stop a release) and the runs of ticks with
// samples written to $4011 (gaps of up to two ticks bridged), rendered at
// NES_RAW_RATE from the start of their first tick.
export function nesSamples(rec) {
  const { apu, last, clock } = rec, hits = [];
  for (const e of apu.dmcEvents) {
    if (e.tick >= last) continue;
    if (e.stop) { hits.push({ tick: e.tick, stop: true }); continue; }
    const n = e.levels.length, mean = e.levels.reduce((a, b) => a + b, 0) / n, pcm = new Uint8Array(n);
    for (let i = 0; i < n; i++) pcm[i] = Math.max(-128, Math.min(127, Math.round((e.levels[i] - mean) * 2))) & 0xFF;
    hits.push({ tick: e.tick, pcm, rate: Math.round(clock / e.period), loop: e.loop, key: e.key });
  }
  const { rawAt, rawVal, rawCount, starts } = apu, digi = (t) => t < last && rawCount[t] >= NES_RAW_WRITES;
  let i = 0;
  for (let t = 0; t < last; t++) {
    if (!digi(t)) continue;
    let e = t;
    while (e + 1 < last && (digi(e + 1) || digi(e + 2) || digi(e + 3))) e++;
    const c0 = starts[t], c1 = starts[e + 1];
    while (i < rawAt.length && rawAt[i] < c0) i++;
    let level = i > 0 ? rawVal[i - 1] : 64, j = i;
    const n = Math.max(1, Math.round((c1 - c0) * NES_RAW_RATE / clock)), step = (c1 - c0) / n, pcm = new Float64Array(n), vals = [];
    for (let k = 0; k < n; k++) {
      const stop = c0 + (k + 1) * step;
      let acc = 0, pos = c0 + k * step;
      while (j < rawAt.length && rawAt[j] < stop) {
        if (rawAt[j] > pos) { acc += level * (rawAt[j] - pos); pos = rawAt[j]; }
        level = rawVal[j]; vals.push(level); j++;
      }
      pcm[k] = (acc + level * (stop - pos)) / step;
    }
    const mean = pcm.reduce((a, b) => a + b, 0) / n, data = new Uint8Array(n);
    for (let k = 0; k < n; k++) data[k] = Math.max(-128, Math.min(127, Math.round((pcm[k] - mean) * 2))) & 0xFF;
    hits.push({ tick: t, pcm: data, rate: NES_RAW_RATE, raw: true, key: 'raw:' + vals.filter((x, k) => k === 0 || x !== vals[k - 1]).join(',') });
    i = j; t = e;
  }
  return hits.sort((a, b) => a.tick - b.tick);
}

// What a tune's expansion chips flag says is left out.
function nesChipsLost(chips) {
  const used = NES_EXPANSIONS.filter((_, i) => chips >> i & 1);
  return used.length ? [`Not carried over: the ${used.join(', ')} expansion sound${used.length > 1 ? 's' : ''} the tune also plays; only the 2A03's own channels are in the song.`] : [];
}

// An NSF or NSFe tune as a song. options: song (1-based), seconds, maxSeconds, exact.
export function readNsf(buf, options = {}) {
  const tune = readNsfFile(buf), rec = runNsf(tune, options), title = tune.titles[rec.song - 1];
  return nesSong({
    name: title && tune.name ? `${tune.name}: ${title}` : title || tune.name, auth: tune.author,
    desc: `NES music (${tune.format})${tune.copyright ? ', ' + tune.copyright : ''}`,
    what: `An NES tune (${tune.format}, ${tune.pal ? 'PAL' : 'NTSC'}), song ${rec.song} of ${tune.songs}, run on an emulated 2A03 at ${rec.hz.toFixed(2)} ticks a second.`,
    lost: nesChipsLost(tune.chips),
  }, rec, options);
}

// A VGM log of the NES APU as a song (readVgm's, for logs with one). cmdLen: vgm.js's.
export function nesVgm(v, cmdLen, options = {}) {
  const rec = runNesVgm(v, cmdLen, options), t = v.tags, others = v.others.filter((c) => c !== 'NES APU'), lost = [];
  if (rec.fds || nesVgmFds(v)) lost.push(`Not carried over: the FDS expansion sound${rec.fds ? ` (${rec.fds} writes)` : ''}.`);
  if (rec.dual) lost.push(`Not carried over: the second NES APU (${rec.dual} writes).`);
  if (others.length) lost.push(`Not carried over: the ${others.join(', ')} in this log.`);
  return nesSong({
    name: t.title || t.game || '', auth: t.author || '',
    desc: [t.game && t.title ? t.game : '', t.system, t.ripper ? 'VGM by ' + t.ripper : ''].filter(Boolean).join(', '),
    what: `A VGM log (${t.system || 'NES'}${t.game ? ', ' + t.game : ''}) of the NES APU, read at ${rec.hz} ticks a second.`, lost,
  }, rec, options);
}
const nesVgmFds = (v) => v.version >= 0x161 && v.headerEnd >= 0x88 && (v.data[0x87] & 0x80) !== 0;
