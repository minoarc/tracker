#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Convert Game Boy music (.gbs) into a Minoarc song (.rsng, the Minoarc song
// format), with the same code Voices opens GBS files with
// (src/gb.js, src/sm83.js):
//
//     node converters/gbs2rsng.js music.gbs [-o music.rsng] [--song N] [--seconds S] [--exact]
//          [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]
//
// The music runs on an emulated Game Boy and what it writes to the sound
// chip is turned into a song: the two pulses, the wave channel and the noise
// each a channel, each note struck at the nearest pitch with bends for what
// the pitch does after (the sweep too), each sound an instrument.
// Unless --seconds is given, it runs for up to 10 minutes and ends where it
// starts repeating itself (the song's loop) or falls silent.
// --song picks a song (1-based; the file's first song by default).
//
// The GBS header names the author and a copyright, not a licence: pass the
// composer's terms with --licn so they end up in the song's LICN chunk.

import fs from 'fs';
import R from '../src/index.js';
import { parseArgs, positive, TEXT_OPTIONS } from '../lib/cli.mjs';

const USAGE = 'usage: node converters/gbs2rsng.js music.gbs [-o music.rsng] [--song N] [--seconds S] [--exact]\n' +
  '       [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]';

function main(argv) {
  const args = parseArgs(argv, { usage: USAGE, options: { ...TEXT_OPTIONS, '--song': (v, o, a) => Math.round(positive(v, o, a)), '--seconds': positive, '--exact': 'flag' } });
  if (args.help) { console.log(USAGE); return; }
  const { input, opt } = args;
  const b = fs.readFileSync(input);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  if (!R.isGbs(new Uint8Array(ab))) die(`${input}: not a GBS file`);
  const tune = R.readGbsFile(ab);
  if (opt.song && opt.song > tune.songs) die(`${input} has ${tune.songs} songs`);
  const song = R.readGbs(ab, { exact: !!opt.exact, song: opt.song, seconds: opt.seconds });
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
  console.log(`  ${out}: ${bytes.length} bytes (${song.instruments.length} instruments, ${song.waves.length} waves, ${song.ticksPerRow} ticks a row)`);
}

function die(msg) { console.error('gbs2rsng: ' + msg); process.exit(1); }

try { main(process.argv.slice(2)); } catch (e) { die(e.message); }
