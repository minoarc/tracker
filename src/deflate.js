// SPDX-License-Identifier: GPL-3.0-only
// Deflate compression (RFC 1951) for PNG (the spectrogram, src/sound.js), from the
// Minoarc studio's src/deflate.js: LZ77 matches found through a hash
// chain, written with the fixed Huffman codes in one block, wrapped as
// zlib (RFC 1950). Small and plain rather than the smallest output.

// Adler-32 of the data, as zlib ends with.
export const adler32 = (b) => {
  let s1 = 1, s2 = 0;
  for (let i = 0; i < b.length; i++) { s1 = (s1 + b[i]) % 65521; s2 = (s2 + s1) % 65521; }
  return (s2 << 16 | s1) >>> 0;
};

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
