// SPDX-License-Identifier: GPL-3.0-only
// The song's sound, without speakers: the engine (engine/player.wasm, the
// console's own audio driver and mixer) rendered as fast as the machine
// allows, then measured (loudness, pitch, note starts, brightness), drawn as
// a spectrogram (PNG) or written as a WAV file. No browser code: the same in
// the page and in Node, so a browser agent and Claude Code hear alike.

import { crc32 } from '../lib/chunks.mjs';
import { CH, noteName } from './format.js';
import { playOrder } from './song.js';
import { writePlay } from './chase.js';
import { zlibDeflate } from '../lib/deflate.mjs';

export const SOUND_RATE = 48000;            // the engine's rate (the page's AudioContext runs at it too)
export const SOUND_MAX_SECONDS = 600;
const ENGINE_PLAYING = 1;

// A compiled engine (WebAssembly.Module) from player.wasm's bytes; one per host.
export function soundEngine(wasmBytes) { return WebAssembly.compile(wasmBytes); }

// A song with only the channels in `keep` sounding. The others keep only
// their tempo changes (effect F, the TEMPO command), so the timing stays.
export function soloSong(song, keep) {
  const s = structuredClone(song), set = new Set(keep);
  for (const p of s.patterns) p.cells.forEach((col, ch) => {
    if (set.has(ch)) return;
    for (let r = 0; r < col.length; r++) {
      const c = col[r];
      if (!c) continue;
      const tempo = (list) => (list || []).filter((x) => x[0] === CH.TEMPO);
      const raw = tempo(c.raw), post = tempo(c.post), fx = c.fx === 15 ? 15 : null;
      col[r] = raw.length || post.length || fx !== null
        ? { note: null, off: false, inst: null, vol: null, fx, param: fx === null ? 0 : c.param, raw, post } : null;
    }
  });
  return s;
}

// The order positions a play from `from` runs through, as the page plays them:
// [[orderPosition, rows]…], and the index the song loops back to (-1: none).
export function playRows(song, from, only) {
  const { seq, loopAt } = playOrder(song, from, only);
  return { rows: seq.map((k) => [k, song.patterns[song.order[k]].rows]), loopAt };
}

// Where a tick of a play is: { orderPosition, pattern, row }, round the loop.
export function tickPlace(song, rows, loopAt, tick) {
  let r = Math.floor(tick / song.ticksPerRow);
  const total = rows.reduce((n, x) => n + x[1], 0);
  if (r >= total) {
    const loopRow = loopAt < 0 ? -1 : rows.slice(0, loopAt).reduce((n, x) => n + x[1], 0);
    r = loopRow >= 0 ? loopRow + (r - loopRow) % (total - loopRow) : total - 1;
  }
  for (const [k, n] of rows) { if (r < n) return { orderPosition: k, pattern: song.order[k], row: r }; r -= n; }
  return null;
}

// Render a play: from order position `from` (only: that position once), for
// `positions` order positions of the play or `seconds`, whichever ends first,
// else to the end of the song (once round, not its loop). Returns the stereo
// frames, and the tick each 256-frame block started on.
export async function renderPlay(engine, song, { from = 0, only = false, positions, seconds, channels } = {}) {
  if (from < 0 || from >= song.order.length) throw new Error(`Order position ${from} is past the end of the order list (${song.order.length} positions).`);
  const s = channels ? soloSong(song, channels) : song;
  const { rows, loopAt } = playRows(s, from, only);
  const span = rows.slice(0, positions || rows.length);
  const endTick = span.reduce((n, x) => n + x[1], 0) * s.ticksPerRow;
  const limit = Math.min(SOUND_MAX_SECONDS, seconds || SOUND_MAX_SECONDS);
  const bytes = writePlay(s, from, only, {}, 0);
  const instance = await WebAssembly.instantiate(engine, {});
  const e = instance.exports;
  if (e._initialize) e._initialize();
  if (e.rp_init() !== 0) throw new Error('The audio engine did not start.');
  e.rp_set(255, 128);
  const p = e.rp_file(bytes.length);
  if (!p) throw new Error('The song is too big for the audio engine.');
  new Uint8Array(e.memory.buffer, p, bytes.length).set(bytes);
  const err = e.rp_load(bytes.length);
  if (err) throw new Error(`The audio engine refused the song (error ${err}).`);
  const block = e.rp_frames(), maxFrames = Math.ceil(limit * SOUND_RATE);
  let left = new Float32Array(Math.min(maxFrames, SOUND_RATE * 8) + block), right = new Float32Array(left.length);
  const ticks = [];
  let n = 0, ended = 'end';
  for (;;) {
    const tick = e.rp_tick();
    if (tick >= endTick) { ended = positions ? 'positions' : 'end'; break; }
    if (n && e.rp_state() !== ENGINE_PLAYING) { ended = 'stopped'; break; }   // it starts playing on its first block
    if (n >= maxFrames) { ended = 'seconds'; break; }
    if (n + block > left.length) {
      const grow = (a) => { const b = new Float32Array(Math.min(maxFrames + block, a.length * 2)); b.set(a); return b; };
      left = grow(left); right = grow(right);
    }
    const f = new Float32Array(e.memory.buffer, e.rp_render(), block * 2);
    for (let i = 0; i < block; i++) { left[n + i] = f[2 * i]; right[n + i] = f[2 * i + 1]; }
    ticks.push(tick);
    n += block;
  }
  n = Math.min(n, maxFrames);
  return { rate: SOUND_RATE, frames: n, left: left.subarray(0, n), right: right.subarray(0, n), block, ticks, song: s, rows, loopAt, ended };
}

// ---------------------------------------------------------------- measuring

// In-place radix-2 FFT of re/im (length a power of two).
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

const FFT_SIZE = 2048;
const HANN = (() => Float32Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1))))();
// Magnitudes of FFT_SIZE frames of `x` from `at` (Hann window; zero past the
// end; the frames' mean taken off first, so a DC offset does not show as bass).
function spectrumAt(x, at) {
  const re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE);
  let mean = 0, n = 0;
  for (let i = 0; i < FFT_SIZE; i++) { const k = at + i; if (k >= 0 && k < x.length) { mean += x[k]; n++; } }
  mean = n ? mean / n : 0;
  for (let i = 0; i < FFT_SIZE; i++) { const k = at + i; re[i] = k >= 0 && k < x.length ? (x[k] - mean) * HANN[i] : 0; }
  fft(re, im);
  const mag = new Float64Array(FFT_SIZE / 2);
  for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(re[i], im[i]) / (FFT_SIZE / 4);
  return mag;
}

const dB = (v) => (v > 1e-6 ? Math.round(200 * Math.log10(v)) / 10 : -120);

// The main pitch of frames [at, at+len) of x (YIN on every second frame):
// { hz, clarity } or null.
export function pitchAt(x, at, len, rate) {
  const step = 2, r = rate / step, n = Math.floor(len / step);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) { const k = at + i * step; y[i] = k < x.length ? x[k] : 0; }
  const minTau = Math.floor(r / 2000), maxTau = Math.min(Math.floor(r / 40), (n >> 1) - 1);
  if (maxTau <= minTau + 2) return null;
  const d = new Float64Array(maxTau + 1), w = n - maxTau;
  for (let tau = 1; tau <= maxTau; tau++) { let s = 0; for (let i = 0; i < w; i++) { const v = y[i] - y[i + tau]; s += v * v; } d[tau] = s; }
  let sum = 0, best = -1;
  const cm = new Float64Array(maxTau + 1); cm[0] = 1;
  for (let tau = 1; tau <= maxTau; tau++) { sum += d[tau]; cm[tau] = sum > 0 ? d[tau] * tau / sum : 1; }
  for (let tau = Math.max(2, minTau); tau < maxTau; tau++) if (cm[tau] < 0.2 && cm[tau] <= cm[tau - 1] && cm[tau] <= cm[tau + 1]) { best = tau; break; }
  if (best < 0) { let m = 1; for (let tau = Math.max(2, minTau); tau < maxTau; tau++) if (cm[tau] < m) { m = cm[tau]; best = tau; } }
  if (best < 0 || cm[best] > 0.5) return null;
  const a = cm[best - 1], b = cm[best], c = cm[best + 1], den = a - 2 * b + c;
  const t = den ? best + (a - c) / (2 * den) : best;                   // the dip between steps
  return { hz: r / t, clarity: Math.round((1 - cm[best]) * 100) / 100 };
}

// A frequency as a note name and cents off it.
export function hzNote(hz) {
  const m = 69 + 12 * Math.log2(hz / 440), n = Math.round(m);
  return n >= 0 && n <= 127 ? { note: noteName(n), cents: Math.round((m - n) * 100) } : null;
}

// Measures of a rendered play, window by window, with each window's place in the song.
export function measurePlay(play, { windowMs = 100, maxWindows = 2000 } = {}) {
  const { rate, frames, left, right, block, ticks, song, rows, loopAt } = play;
  const mono = new Float32Array(frames);
  let peak = 0, sq = 0, clipped = 0;
  for (let i = 0; i < frames; i++) {
    const v = (left[i] + right[i]) / 2;
    mono[i] = v; sq += v * v;
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (a > peak) peak = a;
    if (a >= 1) clipped++;
  }
  let win = Math.max(1, Math.round(windowMs * rate / 1000));
  if (frames / win > maxWindows) win = Math.ceil(frames / maxWindows);
  const windows = [];
  let silent = 0;
  for (let at = 0; at < frames; at += win) {
    const end = Math.min(frames, at + win);
    let s = 0, pk = 0, l2 = 0, r2 = 0;
    for (let i = at; i < end; i++) { s += mono[i] * mono[i]; pk = Math.max(pk, Math.abs(mono[i])); l2 += left[i] * left[i]; r2 += right[i] * right[i]; }
    const rms = Math.sqrt(s / (end - at));
    const place = ticks.length ? tickPlace(song, rows, loopAt, ticks[Math.min(ticks.length - 1, Math.floor(at / block))]) : null;
    const w = { time: Math.round(at / rate * 1000) / 1000 };
    if (place) Object.assign(w, place);
    w.rmsDb = dB(rms); w.peakDb = dB(pk);
    if (l2 + r2 > 0) w.balance = Math.round((Math.sqrt(r2) - Math.sqrt(l2)) / (Math.sqrt(r2) + Math.sqrt(l2)) * 100) / 100;   // -1 left … 1 right
    if (w.rmsDb < -60) silent++;
    else {
      const mid = Math.max(0, Math.floor((at + end) / 2) - FFT_SIZE / 2);
      const p = pitchAt(mono, mid, Math.max(FFT_SIZE, end - at), rate);
      if (p) { w.pitchHz = Math.round(p.hz * 10) / 10; Object.assign(w, hzNote(p.hz) || {}); w.clarity = p.clarity; }
      const mag = spectrumAt(mono, mid);
      let num = 0, den = 0;
      for (let k = 1; k < mag.length; k++) { num += k * rate / FFT_SIZE * mag[k]; den += mag[k]; }
      if (den > 0) w.centroidHz = Math.round(num / den);
    }
    windows.push(w);
  }
  const onsets = noteStarts(mono, play).slice(0, 1000);
  return {
    seconds: Math.round(frames / rate * 1000) / 1000, rate, ended: play.ended,
    peakDb: dB(peak), rmsDb: dB(Math.sqrt(sq / Math.max(1, frames))), clippedFrames: clipped,
    silentShare: windows.length ? Math.round(silent / windows.length * 100) / 100 : 1,
    windowMs: Math.round(win / rate * 1000), windows, onsets: onsets.slice(0, 1000),
  };
}

// Note starts: peaks of the spectral flux (how much new sound comes in, on a
// log scale) every 10 ms, above the flux around them; each with its place in
// the song and the pitch just after it.
export function noteStarts(mono, play) {
  const { rate, block, ticks, song, rows, loopAt } = play, hop = Math.round(rate / 100);
  const flux = [];
  let prev = null;
  for (let at = 0; at < mono.length; at += hop) {
    const mag = spectrumAt(mono, at - FFT_SIZE / 2);
    let f = 0;
    if (prev) for (let k = 2; k < mag.length; k++) { const d = Math.log1p(1000 * mag[k]) - Math.log1p(1000 * prev[k]); if (d > 0) f += d; }
    flux.push(f); prev = mag;
  }
  const out = [];
  let lastAt = -1e9;
  for (let i = 1; i < flux.length - 1; i++) {
    const near = flux.slice(Math.max(0, i - 10), i + 11).sort((a, b) => a - b), median = near[near.length >> 1];
    if (!(flux[i] > flux[i - 1] && flux[i] >= flux[i + 1] && flux[i] > median * 1.5 + 2)) continue;
    const at = i * hop;
    if (at - lastAt < rate * 0.03) continue;
    lastAt = at;
    const o = { time: Math.round(at / rate * 1000) / 1000 };
    const t = ticks[Math.min(ticks.length - 1, Math.floor(at / block))];
    const place = t !== undefined && tickPlace(song, rows, loopAt, t);
    if (place) Object.assign(o, { orderPosition: place.orderPosition, row: place.row });
    const p = pitchAt(mono, at + Math.round(rate * 0.02), FFT_SIZE, rate);
    if (p && p.clarity >= 0.8) Object.assign(o, hzNote(p.hz) || {});
    out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------- the spectrogram

// Voices' colours, dark to light: background, panel, magenta, cyan, text.
export const SPECTRO_STOPS = [[0x07, 0x04, 0x0f], [0x1a, 0x10, 0x33], [0xff, 0x4f, 0xd8], [0x7f, 0xf8, 0xff], [0xf4, 0xf2, 0xff]];
const SPECTRO_MARK = 255;                   // palette index of the order position lines
function spectroPalette() {
  const pal = [];
  for (let i = 0; i < 255; i++) {
    const t = i / 254 * (SPECTRO_STOPS.length - 1), k = Math.min(SPECTRO_STOPS.length - 2, Math.floor(t)), f = t - k;
    pal.push(SPECTRO_STOPS[k].map((c, j) => Math.round(c + (SPECTRO_STOPS[k + 1][j] - c) * f)));
  }
  pal.push([0x4a, 0x42, 0x70]);             // the lines (--faint)
  return pal;
}

// An 8-bit palette PNG.
export function palettePng(width, height, indices, palette) {
  const be = (v) => [v >>> 24, v >>> 16 & 255, v >>> 8 & 255, v & 255];
  const chunk = (type, data) => {
    const td = Uint8Array.from([...type].map((c) => c.charCodeAt(0)).concat(Array.from(data)));
    return [...be(data.length), ...td, ...be(crc32(td))];
  };
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);   // filter 0 each row
  const ihdr = [...be(width), ...be(height), 8, 3, 0, 0, 0];
  return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, ...chunk('IHDR', ihdr), ...chunk('PLTE', palette.flat()),
    ...chunk('IDAT', zlibDeflate(raw)), ...chunk('IEND', [])]);
}

// A spectrogram of a rendered play: time left to right, frequency upwards on
// a log scale from minHz to maxHz, loudness as colour (Voices' palette,
// dark is quiet) over dbRange, with a faint line where each order position starts.
export function spectrogramPng(play, { width = 800, height = 256, minHz = 40, maxHz = 16000, dbRange = 90 } = {}) {
  const { rate, frames, left, right, block, ticks, song, rows, loopAt } = play;
  if (!frames) throw new Error('The play is silent and empty: nothing to draw.');
  width = Math.max(16, Math.min(2000, width | 0)); height = Math.max(32, Math.min(1024, height | 0));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) mono[i] = (left[i] + right[i]) / 2;
  const idx = new Uint8Array(width * height), hop = frames / width;
  const binOf = (y) => minHz * Math.pow(maxHz / minHz, y / (height - 1)) * FFT_SIZE / rate;
  for (let x = 0; x < width; x++) {
    const mag = spectrumAt(mono, Math.round(x * hop + hop / 2 - FFT_SIZE / 2));
    for (let y = 0; y < height; y++) {
      const b = binOf(y), lo = Math.floor(b), hi = Math.max(lo + 1, Math.floor(binOf(y + 1)));
      let m = 0;
      for (let k = lo; k < hi && k < mag.length; k++) m = Math.max(m, mag[k]);
      if (lo + 1 < mag.length && hi === lo + 1) m = mag[lo] + (mag[lo + 1] - mag[lo]) * (b - lo);
      const v = (dB(m) + dbRange) / dbRange;
      idx[(height - 1 - y) * width + x] = Math.max(0, Math.min(254, Math.round(v * 254)));
    }
  }
  const marks = [];
  let last = null;
  for (let x = 0; x < width; x++) {
    const t = ticks[Math.min(ticks.length - 1, Math.floor(x * hop / block))];
    const place = tickPlace(song, rows, loopAt, t);
    const key = place && place.orderPosition + ':' + Math.floor(t / (song.ticksPerRow * song.patterns[place.pattern].rows));
    if (place && key !== last) {
      if (last !== null) for (let y = 0; y < height; y += 2) idx[y * width + x] = SPECTRO_MARK;
      marks.push({ x, time: Math.round(x * hop / rate * 1000) / 1000, orderPosition: place.orderPosition, pattern: place.pattern });
      last = key;
    }
  }
  return { png: palettePng(width, height, idx, spectroPalette()), width, height, seconds: Math.round(frames / rate * 1000) / 1000,
    minHz, maxHz, scale: 'log', dbRange, positions: marks };
}

// ---------------------------------------------------------------- WAV

// A 16-bit stereo WAV of a rendered play.
export function wavBytes(play) {
  const { rate, frames, left, right } = play, out = new Uint8Array(44 + frames * 4), dv = new DataView(out.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + frames * 4, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, frames * 4, true);
  const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  for (let i = 0; i < frames; i++) { dv.setInt16(44 + 4 * i, s16(left[i]), true); dv.setInt16(46 + 4 * i, s16(right[i]), true); }
  return out;
}
