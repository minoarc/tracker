#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Convert SNES music (.spc, a snapshot of the SNES sound module) into a
// Minoarc song (.rsng, the Minoarc song format), with the same code the web
// tracker opens .spc files with (src/snes.js, src/spc700.js):
//
//     node converters/spc2rsng.js tune.spc [-o tune.rsng] [--seconds S] [--exact]
//          [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]
//
// The sound driver runs on an emulated SPC700 and what it writes to the
// S-DSP is turned into a song: each of the 8 voices a channel, each note at
// the nearest pitch with bends for what the pitch does after, each BRR
// sample a 16-bit sample, each sample and envelope an instrument. Unless
// --seconds is given, it runs until it starts repeating itself (the song's
// loop), falls silent or holds still, or to its ID666 length and fade.
//
// The ID666 tags name the game and artist, not a licence: pass the
// composer's terms with --licn so they end up in the song's LICN chunk.

import fs from 'fs';
import R from '../src/index.js';

const USAGE = 'usage: node converters/spc2rsng.js tune.spc [-o tune.rsng] [--seconds S] [--exact]\n' +
  '       [--name TEXT] [--auth TEXT] [--licn TEXT] [--desc TEXT]';

function main(argv) {
  const opt = {};
  let input = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { if (i + 1 >= argv.length) die(`${a} needs a value`); return argv[++i]; };
    const num = () => { const v = Number(val()); if (!(v > 0)) die(`${a} needs a number above 0`); return v; };
    if (a === '-h' || a === '--help') { console.log(USAGE); return; }
    else if (a === '-o' || a === '--output') opt.output = val();
    else if (['--name', '--auth', '--licn', '--desc'].includes(a)) opt[a.slice(2)] = val();
    else if (a === '--seconds') opt.seconds = num();
    else if (a === '--exact') opt.exact = true;
    else if (a.startsWith('-')) die(`unknown option ${a}\n${USAGE}`);
    else if (input === null) input = a;
    else die(USAGE);
  }
  if (input === null) die(USAGE);
  const b = fs.readFileSync(input);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  if (!R.isSpc(new Uint8Array(ab))) die(`${input}: not an SPC file`);
  const song = R.readSpc(ab, { exact: !!opt.exact, seconds: opt.seconds });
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

function die(msg) { console.error('spc2rsng: ' + msg); process.exit(1); }

try { main(process.argv.slice(2)); } catch (e) { die(e.message); }
