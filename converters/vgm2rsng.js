#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Convert a VGM log (.vgm, or gzipped .vgz) into a Minoarc song (.rsng, the Minoarc song format), with the same
// code Voices opens VGM logs with (src/vgm.js):
//
//     node converters/vgm2rsng.js tune.vgz [-o tune.rsng] [--seconds S] [--exact]
//          [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]
//
// The log's register writes become a song, every chip read here sharing the
// 16 channels: the Mega Drive's YM2612 (its DAC samples on a channel of their
// own) and SN76489, the AY-3-8910 / YM2149, the YM2151, YM2413 and OPL chips
// (src/fm.js), the NES APU (src/nes.js) and the Game Boy (src/gb.js). The
// log's loop point is the song's loop;
// --seconds cuts it to a fixed length instead.
//
// The GD3 tag names the composer and the game, not a licence: pass the
// music's terms with --licn so they end up in the song's LICN chunk.

import fs from 'fs';
import R from '../src/index.js';
import { parseArgs, positive, TEXT_OPTIONS } from '../lib/cli.mjs';

const USAGE = 'usage: node converters/vgm2rsng.js tune.vgz [-o tune.rsng] [--seconds S] [--exact]\n' +
  '       [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]';

function main(argv) {
  const args = parseArgs(argv, { usage: USAGE, options: { ...TEXT_OPTIONS, '--seconds': positive, '--exact': 'flag' } });
  if (args.help) { console.log(USAGE); return; }
  const { input, opt } = args;
  const b = fs.readFileSync(input), bytes = new Uint8Array(b.buffer, b.byteOffset, b.length);
  if (!R.isVgm(bytes)) die(`${input}: not a VGM log (.vgm or .vgz)`);
  const song = R.readVgm(bytes, { exact: !!opt.exact, seconds: opt.seconds });
  for (const k of ['name', 'auth', 'licn', 'desc']) if (opt[k]) song[k] = opt[k];
  const out = opt.output || input.replace(/\.[^.]+$/, '') + '.rsng';
  const data = R.writeSong(song);
  R.readContainer(data.buffer, 'RSNG');            // a valid container, or it throws
  fs.writeFileSync(out, data);
  for (const line of song.lost || []) console.error(`warning: ${line}`);
  console.log(`${input}: ${song.name || '(no name)'}${song.auth ? ' by ' + song.auth : ''}, ${song.channels} channels, ` +
    `${song.order.length} positions, ${song.patterns.length} patterns${song.loop >= 0 ? `, loops to position ${song.loop}` : ''}`);
  for (const n of song.notes) console.log('  ' + n);
  console.log(`  ${out}: ${data.length} bytes (${song.instruments.length} instruments, ${song.waves.length} samples, ${song.ticksPerRow} ticks a row)`);
}

function die(msg) { console.error('vgm2rsng: ' + msg); process.exit(1); }

try { main(process.argv.slice(2)); } catch (e) { die(e.message); }
