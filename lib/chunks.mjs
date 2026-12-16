// SPDX-License-Identifier: GPL-3.0-only
// The Minoarc chunk container that .rsng songs and .rgfx graphics share, with CRC-32 and UTF-8 text helpers.
// Keep this file the same, byte for byte, in every Minoarc repository.
// An ES module (Node and the page builds import it), not a classic script.
//
// The layout (the minoarc repository's docs/container-format.md): a 16-byte
// header, then chunks of tag, length, data, zero padding to 4 bytes and a
// CRC-32 of tag, length and data, up to and including END. Text is UTF-8 with
// no terminating zero.

export const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

// CRC-32/ISO-HDLC, as zlib and PNG; `crc` continues an earlier one.
export function crc32(bytes, crc = 0) {
  let c = (crc ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export const utf8Decoder = new TextDecoder('utf-8'), utf8Encoder = new TextEncoder();

// Text as at most `max` bytes of UTF-8, cut at the last whole character that fits.
export function textBytes(text, max = Infinity) {
  const b = utf8Encoder.encode(text || '');
  if (b.length <= max) return b;
  let n = max;
  while (n > 0 && (b[n] & 0xC0) === 0x80) n--;      // b[n] starts the first character left out
  return b.slice(0, n);
}

// Bytes as text; invalid sequences become U+FFFD.
export const bytesText = (b) => utf8Decoder.decode(b);

// A damaged file, or one in a version this cannot read ("unsupported").
export class FormatError extends Error {
  constructor(message, code = 'damaged') { super(message); this.name = 'FormatError'; this.code = code; }
}

// The chunks of a container, END left out: [{ tag, data }]. Throws FormatError.
export function readChunks(buf, magic) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 16 || String.fromCharCode(b[0], b[1], b[2], b[3]) !== magic)
    throw new FormatError(`not a ${magic} file`, 'type');
  if (dv.getUint16(4, true) !== 1) throw new FormatError('unknown container version', 'unsupported');
  const headerSize = dv.getUint32(8, true);
  if (headerSize < 16 || headerSize % 4 || headerSize > b.length) throw new FormatError('damaged header');
  const chunks = [];
  for (let at = headerSize; ;) {
    if (b.length - at < 8) throw new FormatError('the file is cut off (no END chunk)');
    for (let i = 0; i < 4; i++)
      if (b[at + i] < 0x20 || b[at + i] > 0x7E) throw new FormatError(`a chunk at offset ${at} has a bad tag`);
    const tag = String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]), len = dv.getUint32(at + 4, true);
    if (len === 0xFFFFFFFF) throw new FormatError(`the ${tag} chunk has a reserved length`);
    const padded = len + (-len & 3);
    if (at + 12 + padded > b.length) throw new FormatError(`the ${tag} chunk runs past the end`);
    if (crc32(b.subarray(at, at + 8 + len)) !== dv.getUint32(at + 8 + padded, true))
      throw new FormatError(`the ${tag} chunk is damaged (CRC)`);
    if (tag === 'END ') {
      if (len !== 0) throw new FormatError('the END chunk is not empty');
      return chunks;
    }
    chunks.push({ tag, data: b.slice(at + 8, at + 8 + len) });
    at += 12 + padded;
  }
}

// A container of the chunks, END added.
export function writeChunks(magic, chunks) {
  const all = [...chunks, { tag: 'END ', data: new Uint8Array(0) }];
  let size = 16;
  for (const c of all) size += 12 + c.data.length + (-c.data.length & 3);
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = magic.charCodeAt(i);
  dv.setUint16(4, 1, true);
  dv.setUint32(8, 16, true);
  let at = 16;
  for (const c of all) {
    if (!/^[\x20-\x7E]{4}$/.test(c.tag)) throw new Error(`bad chunk tag "${c.tag}"`);
    for (let i = 0; i < 4; i++) out[at + i] = c.tag.charCodeAt(i);
    dv.setUint32(at + 4, c.data.length, true);
    out.set(c.data, at + 8);
    const padded = c.data.length + (-c.data.length & 3);
    dv.setUint32(at + 8 + padded, crc32(out.subarray(at, at + 8 + c.data.length)), true);
    at += 12 + padded;
  }
  return out;
}

// The arrays one after another, as one Uint8Array.
export function concatBytes(arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) { out.set(a, at); at += a.length; }
  return out;
}
