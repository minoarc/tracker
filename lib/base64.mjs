// SPDX-License-Identifier: GPL-3.0-only
// Minoarc base64: bytes to base64 and back, the same in the browser and in
// Node (no Buffer, no btoa), for tool calls that carry a file or a picture.

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Bytes (a Uint8Array, or any list of byte values) as base64, padded with '='.
export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] << 16 | (bytes[i + 1] || 0) << 8 | (bytes[i + 2] || 0);
    out += BASE64_ALPHABET[n >> 18 & 63] + BASE64_ALPHABET[n >> 12 & 63] +
      (i + 1 < bytes.length ? BASE64_ALPHABET[n >> 6 & 63] : '=') + (i + 2 < bytes.length ? BASE64_ALPHABET[n & 63] : '=');
  }
  return out;
}

// Base64 to bytes. A data URL ("data:image/png;base64,...") is taken too;
// white space and missing padding are allowed. Anything else throws, with
// `what` naming the value in the message.
export function base64ToBytes(text, what = 'the data') {
  if (typeof text !== 'string') throw new Error(`${what} must be a base64 string or a data URL.`);
  let s = text.trim();
  const m = /^data:[^,]*;base64,/i.exec(s);
  if (m) s = s.slice(m[0].length);
  else if (/^data:/i.test(s)) throw new Error(`${what} is a data URL without ";base64,": only base64 data URLs are read.`);
  s = s.replace(/\s+/g, '').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) throw new Error(`${what} is not valid base64.`);
  const out = new Uint8Array(Math.floor(s.length * 3 / 4));
  let bits = 0, n = 0, k = 0;
  for (const c of s) {
    bits = bits << 6 | BASE64_ALPHABET.indexOf(c); n += 6;
    if (n >= 8) { n -= 8; out[k++] = bits >> n & 255; }
  }
  return out;
}
