// SPDX-License-Identifier: GPL-3.0-only
// gzip and raw deflate (RFC 1951, 1952) decompression, for .vgz files: the
// library has no dependencies, and the page must read them without one.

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

const INF_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const INF_LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const INF_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577];
const INF_DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const INF_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// A canonical Huffman code from its code lengths: counts per length and symbols in code order.
function infTable(lengths) {
  const count = new Uint16Array(16), symbol = new Uint16Array(lengths.length), offs = new Uint16Array(16);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  for (let l = 1; l < 16; l++) offs[l] = offs[l - 1] + count[l - 1];
  lengths.forEach((l, s) => { if (l) symbol[offs[l]++] = s; });
  return { count, symbol };
}

// Raw deflate data; `size` (if known) sizes the output at once.
export function inflateRaw(src, size = 0) {
  let out = new Uint8Array(Math.max(size, src.length * 4, 1024)), n = 0, pos = 0, bit = 0, bits = 0;
  const need = (k) => { if (n + k > out.length) { const o = new Uint8Array(Math.max(out.length * 2, n + k)); o.set(out); out = o; } };
  const get = (k) => {
    while (bits < k) { if (pos >= src.length) throw new Error('the compressed data is cut off'); bit |= src[pos++] << bits; bits += 8; }
    const v = bit & ((1 << k) - 1); bit >>>= k; bits -= k; return v;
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
      bit = 0; bits = 0;
      const len = src[pos] | src[pos + 1] << 8;
      pos += 4;
      if (pos + len > src.length) throw new Error('the compressed data is cut off');
      need(len); out.set(src.subarray(pos, pos + len), n); n += len; pos += len;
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
          const [rep, val] = s === 16 ? [3 + get(2), lens[i - 1]] : s === 17 ? [3 + get(3), 0] : [11 + get(7), 0];
          lens.fill(val, i, i + rep); i += rep;
        }
      }
      lit = infTable(lens.subarray(0, hlit)); dist = infTable(lens.subarray(hlit));
    } else throw new Error('damaged compressed data');
    for (;;) {
      const s = decode(lit);
      if (s < 256) { need(1); out[n++] = s; continue; }
      if (s === 256) break;
      const len = INF_LEN_BASE[s - 257] + get(INF_LEN_EXTRA[s - 257]), d = decode(dist), back = INF_DIST_BASE[d] + get(INF_DIST_EXTRA[d]);
      if (back > n) throw new Error('damaged compressed data');
      need(len);
      for (let i = 0; i < len; i++, n++) out[n] = out[n - back];
    }
  }
  return out.subarray(0, n);
}
