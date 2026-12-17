#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Convert an NES tune (.nsf, .nsfe) into a Minoarc song (.rsng, the Minoarc
// song format), with the same code Voices opens NES tunes with
// (src/nes.js, the 6502 of src/c64.js):
//
//     node converters/nsf2rsng.js tune.nsf [-o tune.rsng] [--song N] [--seconds S] [--exact]
//          [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]
//
// The tune runs on an emulated 2A03 and what it writes to the APU is turned
// into a song: pulse 1, pulse 2, the triangle and the noise each a channel,
// each note struck at the nearest pitch with bends for what the pitch does
// after, each sound an instrument, and the DMC's samples on a channel of
// their own. Unless --seconds is given, the tune runs for up to 10 minutes
// and ends where it starts repeating itself (the song's loop) or falls
// silent. --song picks a song (1-based; the file's start song by default).
// Expansion chips (VRC6, VRC7, FDS, MMC5, N163, Sunsoft 5B) are left out.
//
// The NSF header names the author and a copyright, not a licence: pass the
// composer's terms with --licn so they end up in the song's LICN chunk.

import fs from 'fs';
import R from '../src/index.js';
import { parseArgs, positive, TEXT_OPTIONS } from '../lib/cli.mjs';

const USAGE = 'usage: node converters/nsf2rsng.js tune.nsf [-o tune.rsng] [--song N] [--seconds S] [--exact]\n' +
  '       [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]';

function main(argv) {
  const args = parseArgs(argv, { usage: USAGE, options: { ...TEXT_OPTIONS, '--song': (v, o, a) => Math.round(positive(v, o, a)), '--seconds': positive, '--exact': 'flag' } });
  if (args.help) { console.log(USAGE); return; }
  const { input, opt } = args;
  const b = fs.readFileSync(input);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  if (!R.isNsf(new Uint8Array(ab)) && !R.isNsfe(new Uint8Array(ab))) die(`${input}: not an NES tune (NSF or NSFe)`);
  const tune = R.readNsfFile(ab);
  if (opt.song && opt.song > tune.songs) die(`${input} has ${tune.songs} songs`);
  const song = R.readNsf(ab, { exact: !!opt.exact, song: opt.song, seconds: opt.seconds });
  if (opt.name) song.name = opt.name;
  if (opt.auth) song.auth = opt.auth;
  if (opt.licn) song.licn = opt.licn;
  if (opt.desc) song.desc = opt.desc;
  const out = opt.output || input.replace(/\.[^.]+$/, '') + '.rsng';
  const bytes = R.writeSong(song);
  R.readContainer(bytes.buffer, 'RSNG');           // a valid container, or it throws
  fs.writeFileSync(out, bytes);
  for (const line of song.lost || []) console.error(`warning: ${line}`);
  console.log(`${input}: ${song.name || '(no name)'}${song.auth ? ' by ' + song.auth : ''}, ${song.channels} channels, ` +
    `${song.order.length} positions, ${song.patterns.length} patterns${song.loop >= 0 ? `, loops to position ${song.loop}` : ''}`);
  for (const n of song.notes) console.log('  ' + n);
  console.log(`  ${out}: ${bytes.length} bytes (${song.instruments.length} instruments, ${song.waves.length} samples, ${song.ticksPerRow} ticks a row)`);
}

function die(msg) { console.error('nsf2rsng: ' + msg); process.exit(1); }

try { main(process.argv.slice(2)); } catch (e) { die(e.message); }
