// SPDX-License-Identifier: GPL-3.0-only
// Deflate (RFC 1951) decompression and compression, with the zlib (RFC 1950) and gzip (RFC 1952) wrappers, for PNG pictures and .vgz logs.
// Keep this file the same, byte for byte, in every Minoarc repository.
// An ES module (Node and the page builds import it), not a classic script:
// the pages must read and write these without a dependency. Compression finds
// LZ77 matches through a hash chain and writes them with the fixed Huffman
// codes in one block: small and plain rather than the smallest output.

// ---------------------------------------------------------------- decompression

const INF_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const INF_LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const INF_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577];
const INF_DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const INF_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// A canonical Huffman code from code lengths: how many codes of each length, and the symbols in code order.
function infTable(lengths) {
  const count = new Uint16Array(16), symbol = new Uint16Array(lengths.length), offs = new Uint16Array(16);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  for (let l = 1; l < 16; l++) offs[l] = offs[l - 1] + count[l - 1];
  lengths.forEach((l, s) => { if (l) symbol[offs[l]++] = s; });
  return { count, symbol };
}

// Adler-32 of the data, as zlib ends with.
export const adler32 = (b) => {
  let a = 1, s = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; s += a; }
    a %= 65521; s %= 65521;
  }
  return (s << 16 | a) >>> 0;
};

// Raw deflate data; `size` (if known) sizes the output at once.
export function inflate(src, size = 0) {
  let out = new Uint8Array(Math.max(size, src.length * 4, 1024)), n = 0, pos = 0, acc = 0, bits = 0;
  const room = (k) => { if (n + k > out.length) { const o = new Uint8Array(Math.max(out.length * 2, n + k)); o.set(out); out = o; } };
  const get = (k) => {
    while (bits < k) {
      if (pos >= src.length) throw new Error('the compressed data is cut off');
      acc |= src[pos++] << bits; bits += 8;
    }
    const v = acc & ((1 << k) - 1); acc >>>= k; bits -= k; return v;
  };
  const decode = (t) => {
    let code = 0, first = 0, index = 0;
    for (let l = 1; l < 16; l++) {
      code |= get(1);
      const c = t.count[l];
      if (code - first < c) return t.symbol[index + code - first];
      index += c; first = (first + c) << 1; code <<= 1;
    }
    throw new Error('damaged compressed data');
  };
  let fixed = null;
  for (let last = 0; !last;) {
    last = get(1);
    const type = get(2);
    if (type === 0) {
      acc = 0; bits = 0;                                        // to the byte boundary
      if (pos + 4 > src.length) throw new Error('the compressed data is cut off');
      const len = src[pos] | src[pos + 1] << 8, nlen = src[pos + 2] | src[pos + 3] << 8;
      if ((len ^ 0xFFFF) !== nlen) throw new Error('damaged compressed data');
      pos += 4;
      if (pos + len > src.length) throw new Error('the compressed data is cut off');
      room(len); out.set(src.subarray(pos, pos + len), n); n += len; pos += len;
      continue;
    }
    let lit, dist;
    if (type === 1) {
      if (!fixed) {
        const l = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
        fixed = [infTable(l), infTable(new Uint8Array(30).fill(5))];
      }
      [lit, dist] = fixed;
    } else if (type === 2) {
      const hlit = get(5) + 257, hdist = get(5) + 1, hclen = get(4) + 4, cl = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) cl[INF_CL_ORDER[i]] = get(3);
      const ct = infTable(cl), lens = new Uint8Array(hlit + hdist);
      for (let i = 0; i < hlit + hdist;) {
        const s = decode(ct);
        if (s < 16) lens[i++] = s;
        else {
          if (s === 16 && i === 0) throw new Error('damaged compressed data');
          const [rep, val] = s === 16 ? [3 + get(2), lens[i - 1]] : s === 17 ? [3 + get(3), 0] : [11 + get(7), 0];
          if (i + rep > lens.length) throw new Error('damaged compressed data');
          lens.fill(val, i, i + rep); i += rep;
        }
      }
      lit = infTable(lens.subarray(0, hlit)); dist = infTable(lens.subarray(hlit));
    } else throw new Error('damaged compressed data');
    for (;;) {
      const s = decode(lit);
      if (s < 256) { room(1); out[n++] = s; continue; }
      if (s === 256) break;
      if (s > 285) throw new Error('damaged compressed data');
      const len = INF_LEN_BASE[s - 257] + get(INF_LEN_EXTRA[s - 257]), d = decode(dist);
      if (d > 29) throw new Error('damaged compressed data');
      const back = INF_DIST_BASE[d] + get(INF_DIST_EXTRA[d]);
      if (back > n) throw new Error('damaged compressed data');
      room(len);
      for (let i = 0; i < len; i++, n++) out[n] = out[n - back];
    }
  }
  return out.subarray(0, n);
}

// zlib data (a PNG's joined IDAT chunks): header, deflate data, Adler-32.
export function zlibInflate(src, size = 0) {
  if (src.length < 6 || (src[0] & 15) !== 8 || ((src[0] << 8) | src[1]) % 31 || (src[1] & 32))
    throw new Error('not zlib data');
  return inflate(src.subarray(2), size);
}

// The raw deflate reader under the name Voices uses.
export const inflateRaw = inflate;

// ---------------------------------------------------------------- gzip

export const isGzip = (b) => b.length >= 18 && b[0] === 0x1F && b[1] === 0x8B && b[2] === 8;

// The data inside a gzip file.
export function gunzip(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isGzip(b)) throw new Error('not a gzip file');
  const flags = b[3];
  let at = 10;
  if (flags & 4) at += 2 + (b[at] | b[at + 1] << 8);    // extra field
  if (flags & 8) while (b[at++]);                        // file name
  if (flags & 16) while (b[at++]);                       // comment
  if (flags & 2) at += 2;                                // header CRC
  const size = (b[b.length - 4] | b[b.length - 3] << 8 | b[b.length - 2] << 16 | b[b.length - 1] << 24) >>> 0;
  return inflateRaw(b.subarray(at), size);
}

// ---------------------------------------------------------------- compression

const DEF_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DEF_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577];
const WINDOW = 32768, MAX_CHAIN = 48, MIN_MATCH = 3, MAX_MATCH = 258;

// The length code (257-285) and distance code (0-29) of a match, found once.
const LEN_CODE = (() => {
  const t = new Uint16Array(259);
  for (let c = 0; c < 29; c++) for (let l = DEF_LEN_BASE[c]; l < (c < 28 ? DEF_LEN_BASE[c + 1] : 259); l++) t[l] = c;
  t[258] = 28;
  return t;
})();
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DEF_DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}

// Raw deflate data.
export function deflate(data) {
  let out = new Uint8Array(Math.max(1024, (data.length * 1.2 | 0) + 64)), n = 0, acc = 0, bits = 0;
  const put = (v, k) => {                          // k bits of v, least significant first
    acc |= v << bits; bits += k;
    while (bits >= 8) {
      if (n >= out.length) { const o = new Uint8Array(out.length * 2); o.set(out); out = o; }
      out[n++] = acc & 255; acc >>>= 8; bits -= 8;
    }
  };
  const putCode = (code, k) => {                   // a Huffman code, most significant bit first
    let r = 0;
    for (let i = 0; i < k; i++) r |= ((code >> i) & 1) << (k - 1 - i);
    put(r, k);
  };
  const lit = (s) => {
    if (s < 144) putCode(0x30 + s, 8);
    else if (s < 256) putCode(0x190 + s - 144, 9);
    else if (s < 280) putCode(s - 256, 7);
    else putCode(0xC0 + s - 280, 8);
  };
  put(1, 1); put(1, 2);                            // the last block, fixed codes
  const head = new Int32Array(1 << 15).fill(-1), prev = new Int32Array(WINDOW);
  const hash = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7FFF;
  const insert = (i) => { if (i + 2 < data.length) { const h = hash(i); prev[i & (WINDOW - 1)] = head[h]; head[h] = i; } };
  for (let i = 0; i < data.length;) {
    let bestLen = 0, bestDist = 0;
    if (i + MIN_MATCH <= data.length) {
      const max = Math.min(MAX_MATCH, data.length - i);
      for (let j = head[hash(i)], chain = 0; j >= 0 && i - j <= WINDOW && chain < MAX_CHAIN; j = prev[j & (WINDOW - 1)], chain++) {
        if (data[j + bestLen] !== data[i + bestLen]) continue;
        let l = 0;
        while (l < max && data[j + l] === data[i + l]) l++;
        if (l > bestLen) { bestLen = l; bestDist = i - j; if (l === max) break; }
      }
    }
    if (bestLen >= MIN_MATCH) {
      const c = LEN_CODE[bestLen];
      lit(257 + c);
      put(bestLen - DEF_LEN_BASE[c], c >= 8 && c < 28 ? ((c - 4) >> 2) : 0);
      const d = distCode(bestDist);
      putCode(d, 5);
      put(bestDist - DEF_DIST_BASE[d], d >= 4 ? (d - 2) >> 1 : 0);
      for (let k = 0; k < bestLen; k++) insert(i + k);
      i += bestLen;
    } else {
      lit(data[i]);
      insert(i);
      i++;
    }
  }
  lit(256);
  if (bits) put(0, 8 - bits);
  return out.slice(0, n);
}

// zlib data: header, deflate data, Adler-32 (big endian).
export function zlibDeflate(data) {
  const body = deflate(data), out = new Uint8Array(body.length + 6), a = adler32(data);
  out[0] = 0x78; out[1] = 0x9C;
  out.set(body, 2);
  out.set([a >>> 24, a >>> 16 & 255, a >>> 8 & 255, a & 255], body.length + 2);
  return out;
}
