#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Convert AY-3-8910 / YM2149 music into a Minoarc song (.rsng, the Minoarc
// song format), with the same code the web tracker opens it with (src/ay.js):
//
//     node converters/ym2rsng.js tune.ym|tune.pt3 [-o tune.rsng] [--seconds S] [--exact]
//          [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]
//
// A YM file (YM2!, YM3!, YM3b, YM5!, YM6!; LHA-packed or not) is the chip's
// registers frame by frame; a Pro Tracker 3 module (.pt3) is played by a PT3
// player first. Either way the registers become a song: the three squares,
// the noise, and (YM5!, YM6!) the digidrums on a channel of their own. The
// file's loop is the song's loop; --seconds cuts it to a fixed length instead.
// VGM logs of the AY chip go through vgm2rsng.js.
//
// Neither format holds a licence: pass the music's terms with --licn so they
// end up in the song's LICN chunk.

import fs from 'fs';
import R from '../src/index.js';

const USAGE = 'usage: node converters/ym2rsng.js tune.ym|tune.pt3 [-o tune.rsng] [--seconds S] [--exact]\n' +
  '       [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]';

function main(argv) {
  const opt = {};
  let input = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { if (i + 1 >= argv.length) die(`${a} needs a value`); return argv[++i]; };
    if (a === '-h' || a === '--help') { console.log(USAGE); return; }
    else if (a === '-o' || a === '--output') opt.output = val();
    else if (['--name', '--auth', '--licn', '--desc'].includes(a)) opt[a.slice(2)] = val();
    else if (a === '--seconds') { const v = Number(val()); if (!(v > 0)) die(`${a} needs a number above 0`); opt.seconds = v; }
    else if (a === '--exact') opt.exact = true;
    else if (a.startsWith('-')) die(`unknown option ${a}\n${USAGE}`);
    else if (input === null) input = a;
    else die(USAGE);
  }
  if (input === null) die(USAGE);
  const b = fs.readFileSync(input), bytes = new Uint8Array(b.buffer, b.byteOffset, b.length);
  const options = { exact: !!opt.exact, seconds: opt.seconds };
  const song = R.isPt3(bytes) ? R.readPt3(bytes, options) : R.isYm(bytes) ? R.readYm(bytes, options)
    : die(`${input}: not a YM file or a Pro Tracker 3 module`);
  if (!song.name) song.name = input.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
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

function die(msg) { console.error('ym2rsng: ' + msg); process.exit(1); }

try { main(process.argv.slice(2)); } catch (e) { die(e.message); }
