// SPDX-License-Identifier: GPL-3.0-only
// PNG pictures: reading every PNG (colour types 0, 2, 3, 4 and 6, bit
// depths 1 to 16, all five row filters, Adam7 interlacing, tRNS
// transparency) and writing true-colour-with-alpha or palette PNGs.
//
// A picture is { width, height, argb: Uint32Array of 0xAARRGGBB }; a palette
// PNG also gives `indices` (Uint8Array) and `palette` (its colours as ARGB,
// tRNS applied), so its exact colour numbers can be kept.
//
// Plain JavaScript with no browser API, so Node can use it too. It imports
// chunks.mjs and deflate.mjs, which must sit beside it.

import { crc32 } from './chunks.mjs';
import { zlibDeflate, zlibInflate } from './deflate.mjs';

export const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];  // x0, y0, dx, dy
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

export const isPng = (b) => b.length >= 8 && PNG_SIGNATURE.every((v, i) => b[i] === v);

function pngPaeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Undo the row filters of one (sub)image in place; rows of `stride` bytes after a filter byte.
function pngUnfilter(data, at, rows, stride, bpp) {
  const out = new Uint8Array(rows * stride);
  for (let y = 0; y < rows; y++) {
    const f = data[at + y * (stride + 1)], src = at + y * (stride + 1) + 1, o = y * stride, up = o - stride;
    if (f > 4) throw new Error(`damaged PNG (row filter ${f})`);
    for (let x = 0; x < stride; x++) {
      const raw = data[src + x], a = x >= bpp ? out[o + x - bpp] : 0, b = y ? out[up + x] : 0, c = y && x >= bpp ? out[up + x - bpp] : 0;
      out[o + x] = (raw + (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pngPaeth(a, b, c))) & 255;
    }
  }
  return out;
}

export function decodePng(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (!isPng(b)) throw new Error('not a PNG file');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let hdr = null, plte = null, trns = null, end = false;
  const idat = [];
  for (let at = 8; at < b.length && !end;) {
    if (at + 12 > b.length) throw new Error('the PNG is cut off');
    const len = dv.getUint32(at), type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    if (len > 0x7FFFFFFF || at + 12 + len > b.length) throw new Error('the PNG is cut off');
    if (crc32(b.subarray(at + 4, at + 8 + len)) !== dv.getUint32(at + 8 + len)) throw new Error(`the PNG's ${type} chunk is damaged (CRC)`);
    const d = b.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      if (len < 13) throw new Error('damaged PNG header');
      const hv = new DataView(d.buffer, d.byteOffset, 13);
      hdr = { width: hv.getUint32(0), height: hv.getUint32(4), depth: d[8], type: d[9], comp: d[10], filter: d[11], interlace: d[12] };
    } else if (type === 'PLTE') plte = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') end = true;
    else if (!(b[at + 4] & 32)) throw new Error(`the PNG needs a chunk this cannot read (${type})`);
    at += 12 + len;
  }
  if (!hdr) throw new Error('the PNG has no header');
  const { width: w, height: h, depth, type, interlace } = hdr;
  if (!(type in PNG_CHANNELS) || !PNG_DEPTHS[type].includes(depth)) throw new Error(`unsupported PNG (colour type ${type}, ${depth} bits)`);
  if (hdr.comp || hdr.filter || interlace > 1) throw new Error('unsupported PNG compression, filter or interlace method');
  if (!w || !h || w * h > 1 << 26) throw new Error('the PNG is empty or too large');
  if (type === 3 && !plte) throw new Error('the palette PNG has no palette');
  if (!idat.length) throw new Error('the PNG has no image data');
  const z = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  idat.reduce((o, d) => { z.set(d, o); return o + d.length; }, 0);

  const ch = PNG_CHANNELS[type], bitsPerPixel = ch * depth, bpp = Math.max(1, bitsPerPixel >> 3);
  const passes = interlace ? PNG_ADAM7.map(([x0, y0, dx, dy]) => [x0, y0, dx, dy, Math.ceil((w - x0) / dx), Math.ceil((h - y0) / dy)])
    : [[0, 0, 1, 1, w, h]];
  let total = 0;
  for (const p of passes) if (p[4] > 0 && p[5] > 0) total += p[5] * (1 + Math.ceil(p[4] * bitsPerPixel / 8));
  const raw = zlibInflate(z, total);
  if (raw.length < total) throw new Error('the PNG image data is cut off');

  // palette and transparency as ARGB
  let pal = null;
  if (type === 3) {
    pal = new Uint32Array(256);
    for (let i = 0; i * 3 + 2 < plte.length && i < 256; i++)
      pal[i] = ((trns && i < trns.length ? trns[i] : 255) << 24 | plte[3 * i] << 16 | plte[3 * i + 1] << 8 | plte[3 * i + 2]) >>> 0;
  }
  const key = trns && (type === 0 || type === 2) && trns.length >= (type === 0 ? 2 : 6)
    ? Array.from({ length: type === 0 ? 1 : 3 }, (_, i) => trns[2 * i] << 8 | trns[2 * i + 1]) : null;
  const max = (1 << depth) - 1;
  const argb = new Uint32Array(w * h), indices = type === 3 ? new Uint8Array(w * h) : null;
  let at = 0;
  for (const [x0, y0, dx, dy, pw, ph] of passes) {
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil(pw * bitsPerPixel / 8), rows = pngUnfilter(raw, at, ph, stride, bpp);
    at += ph * (stride + 1);
    const sample = (o, k) => {                    // channel k of pixel x on row o, full value
      if (depth === 8) return rows[o + k];
      if (depth === 16) return rows[o + 2 * k] << 8 | rows[o + 2 * k + 1];
      return 0;
    };
    for (let y = 0; y < ph; y++) {
      const r0 = y * stride;
      for (let x = 0; x < pw; x++) {
        const px = (y0 + y * dy) * w + x0 + x * dx;
        let v;
        if (depth < 8) {
          const bit = x * depth, byte = rows[r0 + (bit >> 3)];
          v = (byte >> (8 - depth - (bit & 7))) & max;
          if (type === 3) { indices[px] = v; argb[px] = pal[v]; continue; }
          const g = Math.round(v * 255 / max);
          argb[px] = (key && v === key[0] ? 0 : 0xFF000000 | g << 16 | g << 8 | g) >>> 0;
          continue;
        }
        const o = r0 + x * bpp, to8 = (s) => (depth === 16 ? s >> 8 : s);
        if (type === 3) { v = rows[o]; indices[px] = v; argb[px] = pal[v]; continue; }
        if (type === 0) {
          const s = sample(o, 0), g = to8(s);
          argb[px] = (key && s === key[0] ? 0 : 0xFF000000 | g << 16 | g << 8 | g) >>> 0;
        } else if (type === 4) {
          const g = to8(sample(o, 0));
          argb[px] = (to8(sample(o, 1)) << 24 | g << 16 | g << 8 | g) >>> 0;
        } else if (type === 2) {
          const r = sample(o, 0), gg = sample(o, 1), bb = sample(o, 2);
          const clear = key && r === key[0] && gg === key[1] && bb === key[2];
          argb[px] = (clear ? 0 : 0xFF000000 | to8(r) << 16 | to8(gg) << 8 | to8(bb)) >>> 0;
        } else {
          argb[px] = (to8(sample(o, 3)) << 24 | to8(sample(o, 0)) << 16 | to8(sample(o, 1)) << 8 | to8(sample(o, 2))) >>> 0;
        }
      }
    }
  }
  const out = { width: w, height: h, argb, colourType: type, depth, interlaced: !!interlace };
  if (type === 3) { out.indices = indices; out.palette = pal.slice(0, Math.min(256, Math.floor(plte.length / 3))); }
  return out;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// Filter each row with the filter that leaves the smallest sum of bytes (as signed), the usual heuristic.
function pngFilterRows(px, rows, stride, bpp) {
  const out = new Uint8Array(rows * (stride + 1)), trial = new Uint8Array(stride);
  for (let y = 0; y < rows; y++) {
    const o = y * stride, up = o - stride;
    let best = 0, bestSum = Infinity, bestRow = null;
    for (let f = 0; f < 5; f++) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[o + x - bpp] : 0, b = y ? px[up + x] : 0, c = y && x >= bpp ? px[up + x - bpp] : 0;
        const v = (px[o + x] - (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pngPaeth(a, b, c))) & 255;
        trial[x] = v; sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = f; bestRow = trial.slice(); }
    }
    out[y * (stride + 1)] = best;
    out.set(bestRow, y * (stride + 1) + 1);
  }
  return out;
}

// A PNG of ARGB pixels (8-bit RGBA), or of `indices` into `palette` (8-bit palette PNG, tRNS for alpha).
export function encodePng({ width, height, argb, indices, palette }) {
  if (!(width > 0 && height > 0)) throw new Error('a PNG needs a width and a height');
  const ihdr = new Uint8Array(13), hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width); hv.setUint32(4, height);
  ihdr[8] = 8;
  const parts = [Uint8Array.from(PNG_SIGNATURE)];
  let px, stride, bpp;
  if (indices) {
    const n = Math.max(1, Math.min(256, palette.length));
    ihdr[9] = 3;
    const plte = new Uint8Array(n * 3);
    let lastAlpha = -1;
    for (let i = 0; i < n; i++) {
      const c = palette[i] >>> 0;
      plte.set([c >>> 16 & 255, c >>> 8 & 255, c & 255], 3 * i);
      if ((c >>> 24) !== 255) lastAlpha = i;
    }
    parts.push(pngChunk('IHDR', ihdr), pngChunk('PLTE', plte));
    if (lastAlpha >= 0) parts.push(pngChunk('tRNS', Uint8Array.from({ length: lastAlpha + 1 }, (_, i) => palette[i] >>> 24)));
    px = Uint8Array.from(indices); stride = width; bpp = 1;
  } else {
    ihdr[9] = 6;
    parts.push(pngChunk('IHDR', ihdr));
    px = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const c = argb[i] >>> 0;
      px[4 * i] = c >>> 16 & 255; px[4 * i + 1] = c >>> 8 & 255; px[4 * i + 2] = c & 255; px[4 * i + 3] = c >>> 24;
    }
    stride = width * 4; bpp = 4;
  }
  parts.push(pngChunk('IDAT', zlibDeflate(pngFilterRows(px, height, stride, bpp))), pngChunk('IEND', new Uint8Array(0)));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((o, p) => { out.set(p, o); return o + p.length; }, 0);
  return out;
}
