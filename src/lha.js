// SPDX-License-Identifier: GPL-3.0-only
// LHA archives (.lha, .lzh): the first file in one, unpacked. YM files
// (ay.js) usually come packed in one.
//
// Methods -lh0- (stored) and -lh4- to -lh7-: LZSS over a 4-64 KB window,
// coded in blocks with static Huffman tables (Haruhiko Okumura's ar002, as
// in LHarc and LHa): each block holds its code count, the code lengths of
// the length-codes (NT), of the literals and match lengths (NC) and of the
// distance bit counts (NP), then the codes. The codes are canonical, shorter
// ones first, read most significant bit first. Header levels 0, 1 and 2.

export const LHA_NC = 510, LHA_NT = 19;

export const isLha = (b) => b.length >= 24 && b[2] === 0x2D && b[3] === 0x6C && b[4] === 0x68 && b[6] === 0x2D &&   // '-lh?-'
  ((b[5] >= 0x34 && b[5] <= 0x37) || b[5] === 0x30) && b[20] <= 2;

// CRC-16 (IBM, as LHA keeps it)
export function lhaCrc16(d) {
  let c = 0;
  for (let i = 0; i < d.length; i++) { c ^= d[i]; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xA001 : c >>> 1; }
  return c;
}

// The first file of the archive: { name, data }.
export function lhaExtract(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (!isLha(d)) throw new Error('not an LHA archive');
  const u16 = (o) => d[o] | d[o + 1] << 8, u32 = (o) => (u16(o) | u16(o + 2) << 16) >>> 0;
  const text = (o, n) => String.fromCharCode(...d.subarray(o, o + n));
  const method = text(2, 5), size = u32(11), level = d[20];
  let packed = u32(7), start, crc, name = '';
  if (level < 2) {
    const nl = d[21];
    name = text(22, nl); crc = u16(22 + nl); start = d[0] + 2;
    if (level === 1) for (let next = u16(start - 2); next; next = u16(start - 2)) {   // extended headers, counted in the packed size
      if (d[start] === 1) name = text(start + 1, next - 3);
      start += next; packed -= next;
      if (start > d.length) throw new Error('a damaged LHA header');
    }
  } else {
    crc = u16(21);
    for (let p = 26, next = u16(24); next; p += next, next = u16(p - 2)) {
      if (p + next > d.length) throw new Error('a damaged LHA header');
      if (d[p] === 1) name = text(p + 1, next - 3);
    }
    start = u16(0);
  }
  const src = d.subarray(start, start + packed);
  if (src.length < packed) throw new Error('the LHA archive is cut off');
  const dicbit = { '-lh4-': 12, '-lh5-': 13, '-lh6-': 15, '-lh7-': 16 }[method];
  let data;
  if (method === '-lh0-') data = src.slice(0, size);
  else if (dicbit) data = lhaDecode(src, size, dicbit);
  else throw new Error(`the LHA method ${method} is not supported`);
  if (lhaCrc16(data) !== crc) throw new Error('the LHA archive is damaged (CRC)');
  return { name: name.replace(/^.*[\\/\xFF]/, ''), data };
}

// A -lh4- to -lh7- stream unpacked to `size` bytes.
export function lhaDecode(src, size, dicbit) {
  const NP = dicbit + 1, PBIT = dicbit <= 13 ? 4 : 5, TBIT = 5, CBIT = 9;
  const out = new Uint8Array(size);
  let bit = 0;
  const get1 = () => { const b = ((src[bit >> 3] || 0) >> (7 - (bit & 7))) & 1; bit++; return b; };
  const get = (n) => { let v = 0; while (n-- > 0) v = v << 1 | get1(); return v; };
  // a canonical code from its lengths: { first, count, syms } per length, or one symbol of no bits
  const huff = (lens) => {
    const count = new Uint16Array(18), first = new Int32Array(18), offs = new Uint16Array(18), syms = [];
    for (const l of lens) if (l) count[Math.min(l, 17)]++;
    for (let l = 1, code = 0, at = 0; l < 18; l++) { first[l] = code; offs[l] = at; code = (code + count[l]) << 1; at += count[l]; }
    const fill = Uint16Array.from(offs);
    lens.forEach((l, s) => { if (l) syms[fill[Math.min(l, 17)]++] = s; });
    return { count, first, offs, syms };
  };
  const decode = (h) => {
    if (h.single !== undefined) return h.single;
    let code = 0;
    for (let l = 1; l < 18; l++) {
      code = code << 1 | get1();
      const k = code - h.first[l];
      if (k >= 0 && k < h.count[l]) return h.syms[h.offs[l] + k];
    }
    throw new Error('the LHA data is damaged');
  };
  const ptLen = (nn, nbit, special) => {
    const n = get(nbit);
    if (!n) return { single: get(nbit) };
    if (n > nn) throw new Error('the LHA data is damaged');
    const lens = new Uint8Array(nn);
    for (let i = 0; i < n;) {
      let c = get(3);
      if (c === 7) while (get1()) c++;
      lens[i++] = c;
      if (i === special) for (let k = get(2); k > 0 && i < nn; k--) lens[i++] = 0;
    }
    return huff(lens);
  };
  const cLen = (t) => {
    const n = get(CBIT);
    if (!n) return { single: get(CBIT) };
    if (n > LHA_NC) throw new Error('the LHA data is damaged');
    const lens = new Uint8Array(LHA_NC);
    for (let i = 0; i < n;) {
      const c = decode(t);
      if (c <= 2) for (let k = c === 0 ? 1 : c === 1 ? get(4) + 3 : get(CBIT) + 20; k > 0 && i < LHA_NC; k--) lens[i++] = 0;
      else lens[i++] = c - 2;
    }
    return huff(lens);
  };
  let left = 0, ct = null, pt = null, pos = 0;
  while (pos < size) {
    if (!left) {
      left = get(16);
      if (bit > src.length * 8) throw new Error('the LHA data is cut off');
      ct = cLen(ptLen(LHA_NT, TBIT, 3)); pt = ptLen(NP, PBIT, -1);
    }
    left--;
    const c = decode(ct);
    if (c < 256) { out[pos++] = c; continue; }
    let p = decode(pt);
    if (p > 1) p = (1 << (p - 1)) + get(p - 1);
    for (let k = c - 253, from = pos - p - 1; k > 0 && pos < size; k--, from++) out[pos++] = from < 0 ? 0x20 : out[from];
    if (bit > src.length * 8 + 32) throw new Error('the LHA data is cut off');
  }
  return out;
}
