// SPDX-License-Identifier: GPL-3.0-only
// Tests for the song library (src/), run by `npm test`, with Node:
//   1. a random tracker song, every column and effect, written and read back
//      cell for cell, and written again byte for byte the same;
//   2. every song in the given folders opened best effort and with exact
//      timing, written, and read back to the same song (stable), each
//      written file a valid container;
//   3. the chase (each order position's start state): after an edit it
//      matches one worked out from scratch, and a play from each position,
//      or of it on repeat, is a valid container;
//   4. samples and wavetables: a song's waves written and read back the
//      same, shared by two operators, and the Galway songs' SMPL and INST
//      written back byte for byte;
//   5. a ProTracker module, made here: best effort keeps its patterns, order,
//      loop and samples; exact import plays the same notes at the same ticks;
//      both written stably; a copy with its bytes swapped in pairs reads the same.
//   6. the DMXOPL3 bank as General MIDI instruments, and a MIDI file made
//      here: a program over a track name, a name over program 0, the kit,
//      volume and expression, the notes at their times, written stably;
//   7. the converters midi2rsng.js and mod2rsng.js: the same songs from the
//      command line, with only the instruments used and the licences;
//   8. the pages' copy of the library (scripts/build.mjs): the same names, the same
//      bytes;
//   11. the emulated 6510 and C64, and SID tunes made here (a PSID, the same
//      music as an RSID on a raster interrupt, a PSID with samples through the
//      volume register): their notes, loop, samples and the converter;
//   12. a VGM log made here (FM notes, a square, DAC samples, a loop point),
//      plain and gzipped: its notes, grid, loop, samples and the converter.
//   13. VGM logs of the other FM chips made here (YM2151; YM2413 with an
//      SN76489, its ROM and own tones and rhythm; YM3812 and Y8950; YMF262 in
//      4-op mode on 17 channels, packed onto 16): notes, instruments, loop.
//   14. an NSF made here (a 6502 program playing the pulse, triangle, noise
//      and DMC), the same as an NSFe, and a VGM log of the NES APU: their
//      notes, loop, the shared DMC sample and the converter.
//   15. the emulated SM83, a GBS file made here (all four channels, wave RAM,
//      panning) and a VGM log of the same Game Boy writes: notes, loop,
//      waves, duties, positions and the converter.
//   16. the AY-3-8910 / YM2149, made here: a VGM log of the chip, YM files
//      (YM3!, YM5! with a digidrum, plain, lh5-packed and stored in LHA
//      archives) and a Pro Tracker 3 module: their notes, buzzer, noise,
//      loop, samples and the converter.
//   17. the SPC700 (instructions, flags, cycles, timers, ports), BRR samples
//      (filters, a loop decoded with its real history, a one-shot), and an
//      .spc made here whose driver keys on two voices with different samples
//      and pitches: its tags, notes, pan, samples, loop and the converter.

import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import RSNG from '../src/index.js';
import { bundle } from '../scripts/build.mjs';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = process.argv.length > 2 ? process.argv.slice(2) : [path.join(WEB, 'test', 'fixtures', 'martin-galway')];
const R = RSNG;
let checks = 0, failed = 0;
const check = (ok, what) => { checks++; if (!ok) { failed++; console.log('FAIL', what); } };
const json = (x) => JSON.stringify(x, (k, v) => (v instanceof Uint8Array ? Array.from(v) : v));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// 1. a random song
let seed = 7;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const song = R.newSong(6);
Object.assign(song, { name: 'Round trip', auth: 'Test', licn: 'CC0', date: '2026-11-25', ticksPerRow: 3, loop: 2 });
song.patterns.push(R.newPattern(32, 6), R.newPattern(48, 6));
song.order = [0, 1, 2, 1, 0, 2];
for (const p of song.patterns) for (let ch = 0; ch < 6; ch++) for (let r = 0; r < p.rows; r++) {
  if (rnd(3)) continue;
  const c = R.emptyCell(), k = rnd(10);
  if (k < 6) c.note = 24 + rnd(60); else if (k < 7) c.off = true;
  if (!rnd(3)) c.inst = rnd(song.instruments.length);
  if (!rnd(4)) c.vol = rnd(256);
  if (!rnd(3) && !c.off) {
    c.fx = [0, 1, 2, 3, 4, 10, 15][rnd(7)];
    c.param = c.fx === 10 ? (rnd(2) ? (1 + rnd(15)) << 4 : 1 + rnd(15)) : c.fx === 4 ? (1 + rnd(15)) << 4 | rnd(16) : 1 + rnd(255);
    if (c.fx === 3 && c.note === null) c.note = 40;
  }
  if (!R.cellEmpty(c)) p.cells[ch][r] = c;
}
const a = R.writeSong(song), back = R.readSong(a.buffer);
check(json(back.patterns) === json(song.patterns), 'random song: patterns read back');
check(json([back.order, back.loop, back.ticksPerRow, back.name, back.date]) === json([song.order, song.loop, song.ticksPerRow, song.name, song.date]),
  'random song: order, loop, timing and metadata read back');
check(same(R.writeSong(back), a), 'random song: written again the same');
check(R.readContainer(a.buffer, 'RSNG').length >= 6, 'random song: a valid container');

// 2. songs from elsewhere
for (const dir of dirs) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.rsng')).sort()) {
  const buf = fs.readFileSync(path.join(dir, f));
  for (const exact of [false, true]) {
    const what = `${f} (${exact ? 'exact' : 'best effort'})`;
    try {
      const s = R.readSong(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), { exact });
      const out = R.writeSong(s);
      R.readContainer(out.buffer, 'RSNG');
      check(same(R.writeSong(R.readSong(out.buffer)), out), what + ': stable');
    } catch (e) { check(false, what + ': ' + e.message); }
  }
}
// 3. the chase
for (const f of ['wizball_title.rsng', 'gameover_title.rsng', 'arkanoid_title.rsng'].filter((x) => dirs.length && fs.existsSync(path.join(dirs[0], x)))) {
  const buf = fs.readFileSync(path.join(dirs[0], f));
  const s = R.readSong(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const cache = {};
  R.chase(s, cache);
  const k = s.order.length >> 1, p = s.patterns[s.order[k]];
  const c = R.emptyCell(); c.vol = 17; c.raw = [Uint8Array.of(R.CH.FINE, 9)];
  p.cells[0][0] = c;                                 // an edit in the middle
  check(json(R.chase(s, cache)) === json(R.chase(s)), f + ': chase after an edit matches a fresh one');
  check(R.chase(s)[k + 1].ch[0].fine === 9, f + ': the edit carries to the next position');
  let valid = true;
  for (let i = 0; i < s.order.length; i++)
    for (const only of [false, true])
      try { R.readContainer(R.writePlay(s, i, only, cache).buffer, 'RSNG'); } catch (e) { valid = false; }
  check(valid, f + ': a play from every position is a valid song');
}
// 4. samples and wavetables
{
  const w = R.newSong(2), t = R.newTable(48, 'saw'), sm = R.newSample(Array.from({ length: 1001 }, (_, i) => Math.sin(i / 7)), 22050, 57);
  R.quantizeTable(t, 4);
  Object.assign(t, { name: 'buzz' }); Object.assign(sm, { name: 'tone', loopStart: 100, loopLength: 800 });
  const spare = Object.assign(R.newTable(16, 'triangle'), { name: 'spare' });   // used by no operator
  w.waves.push(t, sm, spare);
  const a = w.instruments[0].bytes, b = w.instruments[1].bytes;
  a[20] = R.WAVE_TABLE; R.setU32(a, 36, 0); a[40] = R.WAVE_TABLE; R.setU32(a, 56, 0);   // two operators share the table
  b[20] = R.WAVE_SAMPLE; R.setU32(b, 36, 1);
  w.instruments[2].bytes[20] = R.WAVE_TABLE; R.setU32(w.instruments[2].bytes, 36, R.NO_WAVE);   // none: a plain one is written
  const out = R.writeSong(w), back = R.readSong(out.buffer);
  check(json(back.waves.slice(0, 3)) === json(w.waves), 'waves: read back the same, with their names, used or not');
  check(R.getU32(back.instruments[0].bytes, 16 + 20) === R.getU32(back.instruments[0].bytes, 16 + 40), 'waves: a shared table stays shared');
  check(back.waves[R.getU32(back.instruments[2].bytes, 36)].kind === 'table', 'waves: an operator without a table gets one');
  check(same(R.writeSong(back), out), 'waves: written again the same');
  let exact = 0, all = 0;
  for (const f of fs.readdirSync(dirs[0] || '.').filter((x) => x.endsWith('.rsng'))) {
    const buf = fs.readFileSync(path.join(dirs[0], f)), ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    const hex = (c, tag) => { const x = c.find((y) => y.tag === tag); return x ? Buffer.from(x.data).toString('hex') : ''; };
    const orig = R.readContainer(ab, 'RSNG'), again = R.readContainer(R.writeSong(R.readSong(ab)).buffer, 'RSNG');
    all++; if (hex(orig, 'SMPL') === hex(again, 'SMPL') && hex(orig, 'INST') === hex(again, 'INST')) exact++;
  }
  check(all > 0 && exact === all, `waves: SMPL and INST of ${exact}/${all} songs written back byte for byte`);
}
// each channel's notes of a song, in milliseconds (a speed change can be a tempo change)
function moduleNotes(s, ms) {
  const song = R.compileSong(s).song, dvs = new DataView(song.buffer);
  const flats = Array.from({ length: s.channels }, (_, ch) => R.flattenChannel(song, dvs.getUint32(28 + 4 * ch, true)));
  const tempos = [...flats[0].events].flatMap(([t, c]) => c.filter((e) => e.op === R.CH.TEMPO).map((e) => [t, e.args[0] | e.args[1] << 8])).sort((a, b) => a[0] - b[0]);
  const at = (t) => { let m = 0, t0 = 0, bpm = s.bpm; for (const [tt, b] of tempos) { if (tt >= t) break; m += (tt - t0) * 60000 / (bpm * s.tpb); t0 = tt; bpm = b; } return m + (t - t0) * 60000 / (bpm * s.tpb); };
  return flats.map((f) => [...f.events].filter(([t, c]) => at(t) < ms && c.some((e) => e.op === R.CH.NOTE))
    .map(([t, c]) => Math.round(at(t)) + ':' + c.find((e) => e.op === R.CH.NOTE).args[0]).sort());
}

// 5. a ProTracker module
let modBytes = null, modBest = null;
{
  const nch = 4, mod = new Uint8Array(1084 + 2 * 64 * 4 * nch + 2 * 64);
  const put16 = (o, v) => { mod[o] = v >> 8; mod[o + 1] = v & 255; };
  mod.set(Buffer.from('Test module'), 0);
  for (let i = 0; i < 2; i++) {                          // two 64-byte samples, the second looping
    const o = 20 + 30 * i;
    mod.set(Buffer.from('smp ' + (i + 1)), o);
    put16(o + 22, 32); mod[o + 25] = 48 - 16 * i; put16(o + 26, 0); put16(o + 28, i ? 32 : 1);
  }
  mod[950] = 3; mod.set([0, 1, 0], 952); mod.set(Buffer.from('M.K.'), 1080);
  const cell = (p, r, c, smp, per, fx, prm) => {
    const o = 1084 + p * 1024 + (r * nch + c) * 4;
    mod[o] = (smp & 0xF0) | per >> 8; mod[o + 1] = per & 255; mod[o + 2] = (smp & 15) << 4 | fx; mod[o + 3] = prm;
  };
  for (let r = 0; r < 64; r += 4) cell(0, r, 0, 1, [428, 381, 339, 320][r / 4 % 4], 0, 0);
  cell(0, 8, 1, 2, 214, 0xC, 32); cell(0, 9, 1, 0, 0, 0xA, 0x02); cell(0, 16, 2, 1, 856, 0x0, 0x37);
  cell(1, 0, 0, 2, 254, 0xF, 0x05); cell(1, 4, 3, 1, 302, 0x4, 0x44); cell(1, 31, 0, 0, 0, 0xB, 0x01);   // Bxx: the loop
  for (let i = 0; i < 128; i++) mod[1084 + 2048 + i] = Math.round(100 * Math.sin(i / 5)) & 255;
  const ab = mod.buffer.slice(0), be = R.readMod(ab), ex = R.readMod(ab, { exact: true });
  modBytes = mod; modBest = R.readSong(R.writeSong(be).buffer);
  check(R.isMod(mod) && be.channels === 4 && be.name === 'Test module', 'module: recognised, 4 channels, its name');
  check(json([be.order, be.loop, be.patterns.map((p) => p.rows)]) === json([[0, 1], 1, [64, 64]]),
    'module: order, loop at Bxx, patterns kept');
  const c0 = be.patterns[0].cells[0][0], c1 = be.patterns[0].cells[1][8];
  check(c0.note === 60 && c0.inst === 0 && c1.note === 72 && c1.vol === Math.round(255 * Math.sqrt(32 / 64)),
    'module: notes, instruments and Cxx volume on the columns');
  check(be.patterns[0].cells[2][16].fx === 0 && be.patterns[0].cells[2][16].param === 0x37 && be.patterns[0].cells[1][9].fx === 10,
    'module: arpeggio and volume slide on the effect column');
  check(be.waves.length === 31 && be.waves[1].loopLength === 64 && be.waves[0].format === 1, 'module: samples, 8-bit, with loops');
  // each channel's notes in milliseconds (a speed change is a tempo change in best effort)
  const notes = (s, ms) => {
    const song = R.compileSong(s).song, dvs = new DataView(song.buffer);
    const flats = Array.from({ length: 4 }, (_, ch) => R.flattenChannel(song, dvs.getUint32(28 + 4 * ch, true)));
    const tempos = [...flats[0].events].flatMap(([t, c]) => c.filter((e) => e.op === R.CH.TEMPO).map((e) => [t, e.args[0] | e.args[1] << 8])).sort((a, b) => a[0] - b[0]);
    const at = (t) => { let m = 0, t0 = 0, bpm = s.bpm; for (const [tt, b] of tempos) { if (tt >= t) break; m += (tt - t0) * 60000 / (bpm * s.tpb); t0 = tt; bpm = b; } return m + (t - t0) * 60000 / (bpm * s.tpb); };
    return flats.map((f) => [...f.events].filter(([t, c]) => at(t) < ms && c.some((e) => e.op === R.CH.NOTE))
      .map(([t, c]) => Math.round(at(t)) + ':' + c.find((e) => e.op === R.CH.NOTE).args[0]).sort());
  };
  check(json(notes(be, 9000)) === json(notes(ex, 9000)), 'module: best effort and exact play the same notes at the same times');
  for (const [s, what] of [[be, 'best effort'], [ex, 'exact']]) {
    const out = R.writeSong(s);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `module (${what}): written and read back stably`);
  }
  const sw = mod.slice();
  for (let i = 0; i + 1 < 1084 + 1024; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }   // header and pattern 0
  check(json(R.readMod(sw.buffer).patterns) === json(be.patterns), 'module: bytes swapped in pairs read back the same');
  // a 20-channel module (20CH), one pattern, one looping sample: packed onto 16 or fewer
  const wide = (cellsAt) => {
    const n = 20, w = new Uint8Array(1084 + 64 * 4 * n + 64);
    const p16 = (o, v) => { w[o] = v >> 8; w[o + 1] = v & 255; };
    w.set(Buffer.from('Wide module'), 0); w.set(Buffer.from('loop'), 20); p16(42, 32); w[45] = 64; p16(46, 0); p16(48, 32);
    w[950] = 1; w.set(Buffer.from('20CH'), 1080);
    for (let r = 0; r < 64; r++) for (const [c, per, fx, prm] of cellsAt(r)) {
      const o = 1084 + (r * n + c) * 4, smp = per ? 1 : 0;
      w[o] = (smp & 0xF0) | per >> 8; w[o + 1] = per & 255; w[o + 2] = (smp & 15) << 4 | fx; w[o + 3] = prm;
    }
    for (let i = 0; i < 64; i++) w[1084 + 64 * 4 * n + i] = i % 16 < 8 ? 64 : 192;
    return w.buffer;
  };
  const per = (k) => [856, 808, 762, 720, 678, 640, 604, 570, 538, 508, 480, 453, 428, 404, 381, 360, 339, 320, 302, 285, 269][k];
  // taking turns: a note on channel r at row r, then off (EC0) on the row after
  const tb = wide((r) => (r < 20 ? [[r, per(r), 0, 0]] : []).concat(r && r <= 20 ? [[r - 1, 0, 0xE, 0xC0]] : []));
  const tp = R.readMod(tb), tpx = R.readMod(tb, { exact: true }), tn = [], tpan = [];
  tp.patterns[0].cells.forEach((col) => col.forEach((c, r) => { if (c && c.note !== null) { tn.push(c.note); if (r > 0 && c.raw.some((x) => x[0] === R.CH.POSITION)) tpan.push(r); } }));
  check(tp.channels < 16 && tp.lost.length === 1 && new RegExp(`^The song is rearranged .*20 channels are packed into ${tp.channels},`).test(tp.lost[0]) &&
    json(tn.sort((x, y) => x - y)) === json(Array.from({ length: 20 }, (_, k) => 48 + k)) &&
    tpan.length === 19 && /^A 20-channel module/.test(tp.notes[0]) && json(moduleNotes(tp, 4000)) === json(moduleNotes(tpx, 4000)),
    'module: 20 channels taking turns packed onto fewer, every note kept with its channel\'s pan, best effort and exact alike');
  // 20 notes at once: 16 kept, the rest told to the user
  const ab20 = wide((r) => (r === 0 ? Array.from({ length: 20 }, (_, c) => [c, per(c), 0, 0]) : []));
  const ap = R.readMod(ab20), apx = R.readMod(ab20, { exact: true });
  check(ap.channels === 16 && ap.lost.length === 2 && /^The song is rearranged/.test(ap.lost[0]) && /^4 notes left out where more than 16 sounded at once/.test(ap.lost[1]) &&
    json(apx.lost) === json(ap.lost), 'module: 20 notes at once on 20 channels: 16 kept, what is left out told to the user');
  for (const [sg, what] of [[tp, 'packed best effort'], [tpx, 'packed exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `module (${what}): written and read back stably`);
  }
}
// 6. a MIDI file, with the General MIDI instruments of DMXOPL3
{
  const wb = fs.readFileSync(path.join(WEB, 'banks', 'dmxopl3', 'DMXOPL3-by-sneakernets-GS.wopl'));
  const bank = R.gmBank(wb.buffer.slice(wb.byteOffset, wb.byteOffset + wb.length));
  check(bank.instruments.length === 128 + Object.keys(bank.drums).length && bank.instruments[0].name === 'Acoustic Grand Piano' &&
    bank.instruments[127].name === 'Gunshot' && bank.instruments[128].name.startsWith('Drum: ') && bank.drums[36] && bank.drums[38] &&
    bank.instruments.every((i) => i.bytes.length === R.INSTRUMENT_SIZE), 'bank: 128 programs and the drum kit, by name');
  const vlq = (v) => { const b = [v & 127]; while ((v >>= 7)) b.unshift(128 | (v & 127)); return b; };
  const track = (events) => { const body = events.flat(); return [...Buffer.from('MTrk'), 0, 0, body.length >> 8, body.length & 255, ...body]; };
  const t1 = track([[0, 0xFF, 0x03, 5, ...Buffer.from('Piano')], [0, 0xC0, 48],           // program 48 (String Ensemble 1) beats the name
    [0, 0xB0, 7, 64],                                                                      // channel volume: half
    [0, 0x90, 60, 100], [0, 0x90, 64, 100], [0, 0x90, 67, 100], [...vlq(240), 0xB0, 11, 127 >> 1],   // expression halves it again
    [...vlq(240), 0x80, 60, 0], [0, 0x80, 64, 0], [0, 0x80, 67, 0], [0, 0xFF, 0x2F, 0]]);
  const t2 = track([[0, 0xFF, 0x03, 4, ...Buffer.from('Bass')], [0, 0x91, 40, 100], [...vlq(480), 0x81, 40, 0],   // program 0: the name says bass
    [0, 0xFF, 0x2F, 0]]);
  const t3 = track([[0, 0xFF, 0x51, 3, 0x07, 0xA1, 0x20], [0, 0x99, 36, 120], [...vlq(240), 0x89, 36, 0],   // 120 bpm; a kick
    [0, 0x99, 38, 90], [...vlq(240), 0x89, 38, 0], [0, 0xFF, 0x2F, 0]]);
  const mid = Uint8Array.from([...Buffer.from('MThd'), 0, 0, 0, 6, 0, 1, 0, 3, 480 >> 8, 480 & 255, ...t1, ...t2, ...t3]);
  const s = R.readMidi(mid.buffer, { bank, exact: true });
  check(R.isMidi(mid) && s.instruments.length === bank.instruments.length, 'MIDI: the song has the whole bank');
  check(s.channels === 6 && s.bpm === 120, 'MIDI: a chord on three channels, the bass, kick and snare on their own, the tempo');
  const song = R.compileSong(s).song, dvs = new DataView(song.buffer), heard = [], vols = [];
  for (let ch = 0; ch < s.channels; ch++) {
    const f = R.flattenChannel(song, dvs.getUint32(28 + 4 * ch, true));
    let inst = null;
    for (const [t, c] of [...f.events].sort((a, b) => a[0] - b[0])) for (const e of c) {
      if (e.op === R.CH.INSTRUMENT) inst = e.args[0];
      if (e.op === R.CH.NOTE) heard.push(`${t}:${e.args[0]}:${inst}`);
      if (e.op === R.CH.VOLUME && ch === 0) vols.push(`${t}:${e.args[0]}`);
    }
  }
  const k48 = bank.keyOffset[48], k33 = bank.keyOffset[33], [kick, kickNote] = bank.drums[36], [snare, snareNote] = bank.drums[38];
  const want = [`0:${60 + k48}:48`, `0:${64 + k48}:48`, `0:${67 + k48}:48`, `0:${40 + k33}:33`, `0:${kickNote}:${kick}`, `12:${snareNote}:${snare}`];
  check(json(heard.sort()) === json(want.sort()), 'MIDI: notes, times and instruments (program over name, name over program 0, the kit)');
  const v = (x) => Math.round(255 * 100 / 127 * x);
  check(json(vols) === json([`0:${v(64 / 127)}`, `12:${v(64 / 127 * 63 / 127)}`]), 'MIDI: volume and expression set and change the volume');
  const out = R.writeSong(s);
  check(same(R.writeSong(R.readSong(out.buffer)), out), 'MIDI: written and read back stably');
  check(json(s.lost) === json([]), 'MIDI: nothing left out of a song that fits');
  const wide = track([[0, 0xFF, 0x03, 4, ...Buffer.from('Wide')], ...Array.from({ length: 18 }, (_, k) => [0, 0x90, 40 + k, 100]),   // 18 notes at once
    [...vlq(480), 0x80, 40, 0], ...Array.from({ length: 17 }, (_, k) => [0, 0x80, 41 + k, 0]), [0, 0xFF, 0x2F, 0]]);
  const sw = R.readMidi(Uint8Array.from([...Buffer.from('MThd'), 0, 0, 0, 6, 0, 0, 0, 1, 480 >> 8, 480 & 255, ...wide]).buffer, { bank });
  check(sw.channels === 16 && sw.lost.length === 1 && /2 notes on 2 channels left out; the song player has 16 channels/.test(sw.lost[0]),
    'MIDI: a part with more notes at once than 16 channels: what is left out, for the user');

  // 7. the converters: the same code from the command line
  const { execFileSync } = await import('child_process');
  const os = await import('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsng-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.mid'), mid);
    const tool = (name, args) => execFileSync('node', [path.join(WEB, 'converters', name), ...args], { encoding: 'utf8' });
    const log = tool('midi2rsng.js', [path.join(tmp, 't.mid'), '-o', path.join(tmp, 't.rsng'), '--licn', 'CC0', '--exact']);
    const conv = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer);
    check(/6 channels, 4 instruments/.test(log) && conv.licn.startsWith('CC0\n') && conv.licn.includes('DMXOPL3'),
      'midi2rsng.js: a song with the licence given and the bank\'s notice');
    check(json(conv.instruments.map((i) => i.name)) === json([33, 48, kick, snare].map((i) => bank.instruments[i].name)) &&
      conv.instruments.every((i, k) => same(i.bytes, bank.instruments[[33, 48, kick, snare][k]].bytes)),
      'midi2rsng.js: only the instruments it uses, the bank\'s own');
    fs.writeFileSync(path.join(tmp, 'm.mod'), modBytes);
    const mlog = tool('mod2rsng.js', [path.join(tmp, 'm.mod'), '-o', path.join(tmp, 'm.rsng')]);
    const mconv = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 'm.rsng'))).buffer);
    check(/4 channels, 2 positions, 2 patterns, loops to position 1/.test(mlog) && json(mconv.patterns) === json(modBest.patterns),
      'mod2rsng.js: the module as the tracker opens it');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 8. the pages' copy: the modules joined into one script (scripts/build.mjs) give the same library
{
  const box = { globalThis: null, TextDecoder, TextEncoder };   // what a page has
  box.globalThis = box;
  vm.runInNewContext(bundle(), box);
  const B = box.RSNG;
  check(B && json(Object.keys(B).sort()) === json(Object.keys(R).sort()), 'bundle: the same names as the modules');
  const song = R.newSong(3);
  song.patterns[0].cells[1][4] = Object.assign(R.emptyCell(), { note: 60, inst: 2, vol: 99, fx: 4, param: 0x34 });
  check(same(B.writeSong(song), R.writeSong(song)), 'bundle: writes a song byte for byte as the modules do');
}
// 9. Scream Tracker 3 and FastTracker 2 modules, made here
{
  // --- S3M: 2 channels (left, right), one unsigned 8-bit looping sample, two patterns
  const S = new Uint8Array(4096), sdv = new DataView(S.buffer);
  S.set(Buffer.from('S3M test'), 0); S[28] = 0x1A; S[29] = 16;
  sdv.setUint16(32, 3, true); sdv.setUint16(34, 1, true); sdv.setUint16(36, 2, true); sdv.setUint16(40, 0x1320, true); sdv.setUint16(42, 2, true);
  S.set(Buffer.from('SCRM'), 44); S[48] = 64; S[49] = 6; S[50] = 125; S[51] = 0x80 | 48;
  for (let c = 0; c < 32; c++) S[64 + c] = c === 0 ? 0 : c === 1 ? 8 : 255;
  S.set([0, 1, 0], 96);                                        // orders
  const insPara = 0x80 / 16, pat0 = 0x100 / 16, pat1 = 0x200 / 16, smpPara = 0x300 / 16;
  sdv.setUint16(99, insPara, true); sdv.setUint16(101, pat0, true); sdv.setUint16(103, pat1, true);
  const io = 0x80; S[io] = 1; S.set(Buffer.from('tone'), io + 1); S[io + 13] = 0; sdv.setUint16(io + 14, smpPara, true);
  sdv.setUint32(io + 16, 64, true); sdv.setUint32(io + 20, 16, true); sdv.setUint32(io + 24, 64, true); S[io + 28] = 40; S[io + 31] = 1;
  sdv.setUint32(io + 32, 16726, true); S.set(Buffer.from('square tone'), io + 48); S.set(Buffer.from('SCRS'), io + 76);
  for (let k = 0; k < 64; k++) S[0x300 + k] = k % 16 < 8 ? 0xC0 : 0x40;   // unsigned: 0xC0 is +64, 0x40 is -64
  const pattern = (at, rows) => {                              // rows: [[row, [[ch, note, inst, vol, cmd, prm], ...]]]
    let q = at + 2;
    for (let r = 0; r < 64; r++) {
      for (const [ch, n, ins, vol, cmd, prm] of (rows.find((x) => x[0] === r) || [0, []])[1]) {
        S[q++] = ch | (n !== null ? 32 : 0) | (vol !== null ? 64 : 0) | (cmd ? 128 : 0);
        if (n !== null) { S[q++] = n; S[q++] = ins; }
        if (vol !== null) S[q++] = vol;
        if (cmd) { S[q++] = cmd; S[q++] = prm; }
      }
      S[q++] = 0;
    }
    sdv.setUint16(at, q - at, true);
  };
  const L = (c) => c.charCodeAt(0) - 64;
  pattern(0x100, [[0, [[0, 0x40, 1, 48, L('A'), 6], [1, 0x44, 1, null, L('T'), 125]]], [4, [[0, 0x47, 1, null, L('J'), 0x37]]],
    [8, [[1, 0x52, 1, 20, L('D'), 0x04]]], [12, [[0, 254, 0, null, 0, 0]]], [16, [[0, 0x40, 1, null, L('C'), 0]]]]);
  pattern(0x200, [[0, [[0, 0x45, 1, null, 0, 0]]], [32, [[1, 0x49, 1, 64, 0, 0]]]]);
  const sb = S.buffer.slice(0), s3 = R.readTracked(sb), s3x = R.readTracked(sb, { exact: true });
  check(R.isS3m(S) && s3.channels === 2 && s3.name === 'S3M test' && json(s3.order) === json([0, 1, 0]) && s3.patterns[0].rows === 17,
    'S3M: channels, name, order, a pattern ending at its break');
  const c00 = s3.patterns[0].cells[0][0], c10 = s3.patterns[0].cells[1][0];
  check(c00.note === 60 && c00.inst === 0 && c00.vol === Math.round(255 * Math.sqrt(48 / 64)) && c10.note === 64 &&
    s3.patterns[0].cells[0][4].fx === 0 && s3.patterns[0].cells[0][4].param === 0x37 && s3.patterns[0].cells[1][8].fx === 10 &&
    s3.patterns[0].cells[0][12].off, 'S3M: notes, instrument, volume column, arpeggio, volume slide, note cut');
  const w3 = s3.waves[0];
  check(w3.format === 1 && w3.frames === 64 && w3.loopStart === 16 && w3.loopLength === 48 && w3.data[0] === 64 && w3.data[8] === 0xC0 &&
    w3.rate === Math.round(16726 * 14317056 / (8363 * 16 * 107)), 'S3M: an unsigned sample made signed, its loop and its C-4 rate');
  check(c00.raw.some((r) => r[0] === R.CH.POSITION && r[1] === ((0x30 - 128) & 255)) &&
    c10.raw.some((r) => r[0] === R.CH.POSITION && r[1] === ((0xC0 - 128) & 255)), 'S3M: the channels\' left and right');
  check(json(moduleNotes(s3, 7000)) === json(moduleNotes(s3x, 7000)), 'S3M: best effort and exact play the same notes at the same times');

  // --- XM: 2 channels, linear frequencies, one instrument with two samples (8-bit below C-4, 16-bit ping-pong from C-4)
  const parts = [], u8 = (...v) => parts.push(Uint8Array.from(v)), str = (t, n) => { const b = new Uint8Array(n); b.set(Buffer.from(t).subarray(0, n)); parts.push(b); };
  const le16 = (v) => u8(v & 255, v >> 8), le32 = (v) => u8(v & 255, v >> 8 & 255, v >> 16 & 255, v >>> 24);
  str('Extended Module: ', 17); str('XM test', 20); u8(0x1A); str('test', 20); le16(0x0104); le32(276);
  le16(2); le16(0); le16(2); le16(1); le16(1); le16(1); le16(6); le16(125);
  const ord = new Uint8Array(256); parts.push(ord);           // orders: 0, 0
  const rows = Array.from({ length: 32 }, () => [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]]);
  rows[0][0] = [37, 1, 0x10 + 50, 0, 0];                       // C-3 (MIDI 48): the 8-bit sample, volume column 50
  rows[0][1] = [49, 1, 0, 0x1, 2];                             // C-4: the 16-bit sample, slide up 2
  rows[8][0] = [97, 0, 0, 0, 0];                               // key off: the envelope releases and fades
  rows[16][1] = [53, 1, 0, 0, 0];
  const pdata = [];
  for (const r of rows) for (const [n, i, v, f, pp] of r) {
    if (!(n || i || v || f || pp)) { pdata.push(0x80); continue; }
    pdata.push(0x80 | (n ? 1 : 0) | (i ? 2 : 0) | (v ? 4 : 0) | (f ? 8 : 0) | (pp ? 16 : 0));
    if (n) pdata.push(n); if (i) pdata.push(i); if (v) pdata.push(v); if (f) pdata.push(f); if (pp) pdata.push(pp);
  }
  le32(9); u8(0); le16(32); le16(pdata.length); parts.push(Uint8Array.from(pdata));
  const ih = new Uint8Array(263), idv = new DataView(ih.buffer);   // instrument header (263 bytes) with its sample map and envelope
  idv.setUint32(0, 263, true); ih.set(Buffer.from('lead'), 4); idv.setUint16(27, 2, true); idv.setUint32(29, 40, true);
  for (let k = 48; k < 96; k++) ih[33 + k] = 1;                // C-4 and up: sample 1
  [[0, 64], [4, 48], [20, 0]].forEach(([x, y], k) => { idv.setUint16(129 + 4 * k, x, true); idv.setUint16(131 + 4 * k, y, true); });
  ih[225] = 3; ih[227] = 1; ih[233] = 1 | 2; idv.setUint16(239, 4096, true);   // 3 points, sustain at point 1, fade-out
  parts.push(ih);
  const sh = (len, ls, ll, vol, type, rel, name) => { le32(len); le32(ls); le32(ll); u8(vol, 0, type, 128, rel, 0); str(name, 22); };
  sh(8, 0, 0, 64, 0, 0, 'low'); sh(16, 4, 8, 48, 16 | 2, 0, 'high');
  const v8 = [0, 40, 80, 40, 0, -40, -80, -40], v16 = [0, 1000, 2000, 3000, 4000, 3000, 2000, 1000];
  let acc = 0; u8(...v8.map((v) => { const dlt = (v - acc) & 255; acc = v; return dlt; }));
  acc = 0; for (const v of v16) { const dlt = (v - acc) & 0xFFFF; acc = v; le16(dlt); }
  const X = Uint8Array.from(parts.flatMap((p) => [...p])), xb = X.buffer.slice(0);
  const xm = R.readTracked(xb), xmx = R.readTracked(xb, { exact: true });
  check(R.isXm(X) && xm.channels === 2 && xm.instruments.length === 2 && xm.instruments[0].name === 'lead: low' && xm.instruments[1].name === 'lead: high',
    'XM: an instrument with two samples is two instruments, by name');
  const x0 = xm.patterns[0].cells[0][0], x1 = xm.patterns[0].cells[1][0];
  check(x0.note === 48 && x0.inst === 0 && x0.vol === Math.round(255 * Math.sqrt(50 / 64)) && x1.note === 60 && x1.inst === 1 &&
    x1.fx === 1 && x1.param === Math.round(1200 * Math.log2(2 ** (8 / 768))) && xm.patterns[0].cells[0][8].off,
    'XM: the key map picks the sample, the volume column, a linear slide in cents, key off');
  const hw = xm.waves[1], hv = (k) => { const v = hw.data[2 * k] | hw.data[2 * k + 1] << 8; return v >= 0x8000 ? v - 0x10000 : v; };
  check(hw.format === 0 && hw.frames === 8 && hw.loopStart === 2 && hw.loopLength === 6 && json([0, 1, 2, 3, 4, 5, 6, 7].map(hv)) ===
    json([0, 1000, 2000, 3000, 4000, 3000, 4000, 3000]) && xm.waves[0].data[2] === 80,
    'XM: delta samples decoded, a ping-pong loop unrolled forward (2 3 4 5 4 3 …)');
  const fl = (s, ch) => { const song = R.compileSong(s).song; return R.flattenChannel(song, new DataView(song.buffer).getUint32(28 + 4 * ch, true)); };
  const e0 = [...fl(xmx, 0).events].sort((a, b) => a[0] - b[0]), vols = e0.flatMap(([t, c]) => c.filter((e) => e.op === R.CH.VOLUME).map((e) => [t, e.args[0]]));
  const after = vols.filter(([t]) => t > 48 && t < 192).map(([, v]) => v);   // the first pass (the order plays the pattern twice)
  check(vols.some(([t, v]) => t < 48 && v < vols[0][1]) && after.length > 3 && after.every((v, k) => !k || v <= after[k - 1]) && after[after.length - 1] < after[0],
    'XM exact: the envelope falls to its sustain, then after key off fades');
  const bends = [...fl(xmx, 1).events].filter(([t]) => t > 0 && t < 6).map(([t, c]) => [t, (c.find((e) => e.op === R.CH.BEND) || {}).args]);
  const cents = (a) => ((a[0] | a[1] << 8) << 16 >> 16);
  check(bends.length === 5 && bends.every(([t, a]) => a && Math.abs(cents(a) - Math.round(t * 1200 * 8 / 768)) <= 1),
    'XM exact: a linear slide of 2 rises 12.5 cents a tick');
  check(json(moduleNotes(xm, 4000)) === json(moduleNotes(xmx, 4000)), 'XM: best effort and exact play the same notes at the same times');
  for (const [sg, what] of [[s3, 'S3M best effort'], [s3x, 'S3M exact'], [xm, 'XM best effort'], [xmx, 'XM exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `${what}: written and read back stably`);
  }
}
// 10. an Impulse Tracker module, made here: instrument mode, linear pitch, two compressed samples
{
  const I = new Uint8Array(4096), idv = new DataView(I.buffer), w16 = (o, v) => idv.setUint16(o, v, true), w32 = (o, v) => idv.setUint32(o, v, true);
  I.set(Buffer.from('IMPM'), 0); I.set(Buffer.from('IT test'), 4);
  w16(0x20, 2); w16(0x22, 1); w16(0x24, 2); w16(0x26, 1); w16(0x28, 0x0214); w16(0x2A, 0x0214); w16(0x2C, 1 | 4 | 8);
  I[0x30] = 128; I[0x31] = 48; I[0x32] = 6; I[0x33] = 125;
  for (let c = 0; c < 64; c++) { I[0x40 + c] = c === 0 ? 0 : c === 1 ? 64 : 128 | 32; I[0x80 + c] = 64; }
  I[0xC0] = 0; I[0xC1] = 255;
  const INS = 0x100, SMP1 = 0x400, SMP2 = 0x450, PAT = 0x500, DATA1 = 0x700, DATA2 = 0x780;
  w32(0xC2, INS); w32(0xC6, SMP1); w32(0xCA, SMP2); w32(0xCE, PAT);
  // the instrument: below C-5 sample 1, from C-5 sample 2; a volume envelope with a sustain point; fade-out
  I.set(Buffer.from('IMPI'), INS); w16(INS + 0x14, 64); I[INS + 0x18] = 128; I.set(Buffer.from('lead'), INS + 0x20);
  for (let n = 0; n < 120; n++) { I[INS + 0x40 + 2 * n] = n; I[INS + 0x41 + 2 * n] = n < 60 ? 1 : 2; }
  I[INS + 0x130] = 1 | 4; I[INS + 0x131] = 3; I[INS + 0x134] = 1; I[INS + 0x135] = 1;
  [[64, 0], [48, 4], [0, 20]].forEach(([v, t], k) => { I[INS + 0x136 + 3 * k] = v; w16(INS + 0x137 + 3 * k, t); });
  // sample 1: 8-bit IT 2.14, its stream switching width 9 -> 8 -> 7 -> 5 -> 4 (all three escape methods)
  const v8 = [0, 40, 80, 40, 0, -10, -20, -10, -5, 0];
  const bits = [], put = (v, n) => { for (let k = 0; k < n; k++) bits.push((v >> k) & 1); };
  put(0, 9); put(40, 9); put(0x107, 9);                          // width 9; then 0x100 | 7: width 8
  put(40, 8); put(216, 8); put(123 + 7, 8);                       // -40; then the band above 123: width 7
  put(88, 7); put(59 + 5, 7);                                     // -40; width 5
  put(22, 5); put(22, 5); put(10, 5); put(16, 5); put(3, 3);      // -10 -10 10; then 1 << 4 and 3 + 1: width 4
  put(5, 4); put(5, 4);
  const packed = Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, k) => bits.slice(8 * k, 8 * k + 8).reduce((a, b, i) => a | b << i, 0));
  w16(DATA1, packed.length); I.set(packed, DATA1 + 2);
  const smp = (o, name, flg, cvt, vol, gvl, len, ls, le, c5, at) => {
    I.set(Buffer.from('IMPS'), o); I[o + 0x11] = gvl; I[o + 0x12] = flg; I[o + 0x13] = vol; I.set(Buffer.from(name), o + 0x14);
    I[o + 0x2E] = cvt; w32(o + 0x30, len); w32(o + 0x34, ls); w32(o + 0x38, le); w32(o + 0x3C, c5); w32(o + 0x48, at);
  };
  smp(SMP1, 'low', 1 | 8, 1, 64, 64, v8.length, 0, 0, 8363, DATA1);
  // sample 2: 16-bit IT 2.15 (deltas of deltas) at width 17, half its global volume, a ping-pong loop, twice the rate
  const v16 = [0, 1000, 2000, 3000, 4000, 3000, 2000, 1000], e16 = [0, 1000, 0, 0, 0, -2000, 0, 0];
  bits.length = 0; for (const e of e16) put(e & 0xFFFF, 17);
  const packed2 = Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, k) => bits.slice(8 * k, 8 * k + 8).reduce((a, b, i) => a | b << i, 0));
  w16(DATA2, packed2.length); I.set(packed2, DATA2 + 2);
  smp(SMP2, 'high', 1 | 2 | 8 | 16 | 64, 1 | 4, 48, 32, v16.length, 2, 6, 16726, DATA2);
  // the pattern: 32 rows, 2 channels
  const cellsIt = { 0: [[48, 1, 50, 0, 0], [60, 1, 255, 6, 2]], 4: [null, null], 8: [[255, 0, 255, 0, 0], null], 12: [null, [254, 0, 255, 0, 0]], 16: [null, [64, 1, 255, 0, 0]] };
  cellsIt[4][0] = [-1, 0, 255, 22, 128];                         // V80: global volume (all of it)
  const pd = [];
  for (let r = 0; r < 32; r++) {
    (cellsIt[r] || []).forEach((cl, c) => {
      if (!cl) return;
      const [n, ins, vp, cmd, prm] = cl, mask = (n >= 0 ? 1 : 0) | (ins ? 2 : 0) | (vp !== 255 ? 4 : 0) | (cmd ? 8 : 0);
      pd.push((c + 1) | 128, mask);
      if (n >= 0) pd.push(n); if (ins) pd.push(ins); if (vp !== 255) pd.push(vp); if (cmd) pd.push(cmd, prm);
    });
    pd.push(0);
  }
  w16(PAT, pd.length); w16(PAT + 2, 32); I.set(pd, PAT + 8);
  const ib = I.buffer.slice(0), it = R.readTracked(ib), itx = R.readTracked(ib, { exact: true });
  check(R.isIt(I) && it.channels === 2 && it.name === 'IT test' && it.patterns[0].rows === 32 && json(it.order) === json([0]) &&
    it.instruments.length === 2 && it.instruments[0].name === 'lead: low' && it.instruments[1].name === 'lead: high',
    'IT: channels, name, order, an instrument with two samples is two instruments');
  const iw0 = it.waves[0], s8 = [...iw0.data].map((v) => (v << 24) >> 24);
  check(iw0.format === 1 && json(s8) === json(v8) && iw0.rate === 8363, 'IT: an IT 2.14 sample unpacked through all three width changes, its C-5 rate');
  const iw1 = it.waves[1], h16 = (k) => (iw1.data[2 * k] | iw1.data[2 * k + 1] << 8) << 16 >> 16;
  check(iw1.format === 0 && iw1.frames === 8 && iw1.loopStart === 2 && iw1.loopLength === 6 && iw1.rate === 16726 &&
    json([0, 1, 2, 3, 4, 5, 6, 7].map(h16)) === json([0, 500, 1000, 1500, 2000, 1500, 2000, 1500]),
    'IT: an IT 2.15 16-bit sample unpacked, its global volume applied, a ping-pong loop unrolled');
  const i0 = it.patterns[0].cells[0][0], i1 = it.patterns[0].cells[1][0], cut = it.patterns[0].cells[1][12];
  check(i0.note === 48 && i0.inst === 0 && i0.vol === Math.round(255 * Math.sqrt(50 / 64)) && i1.note === 60 && i1.inst === 1 &&
    i1.fx === 1 && i1.param === Math.round(1200 * Math.log2(2 ** (8 / 768))) && it.patterns[0].cells[0][8].off && cut.off && cut.vol === 0,
    'IT: the key map picks the sample, the volume column, a linear slide in cents, note off and note cut');
  check(i0.raw.some((r) => r[0] === R.CH.POSITION && r[1] === 0x80) && i1.raw.some((r) => r[0] === R.CH.POSITION && r[1] === 127),
    'IT: the channels\' pans');
  const flI = (s, ch) => { const song = R.compileSong(s).song; return R.flattenChannel(song, new DataView(song.buffer).getUint32(28 + 4 * ch, true)); };
  const ev = [...flI(itx, 0).events].sort((a, b) => a[0] - b[0]), iv = ev.flatMap(([t, c]) => c.filter((e) => e.op === R.CH.VOLUME).map((e) => [t, e.args[0]]));
  const rel = iv.filter(([t]) => t > 48).map(([, v]) => v);
  check(iv.some(([t, v]) => t < 48 && v < iv[0][1]) && rel.length > 3 && rel.every((v, k) => !k || v <= rel[k - 1]) && rel[rel.length - 1] < rel[0],
    'IT exact: the envelope falls to its sustain, then after note off fades');
  check(json(moduleNotes(it, 4000)) === json(moduleNotes(itx, 4000)), 'IT: best effort and exact play the same notes at the same times');
  check(json(it.lost) === json([]) && json(itx.lost) === json([]), 'IT: nothing left out of a module that fits');
  const wideIt = I.slice(), wd = new DataView(wideIt.buffer), wp = [];   // the same module with notes on 20 channels
  for (let c = 0; c < 64; c++) wideIt[0x40 + c] = c < 20 ? 32 : 128 | 32;
  for (let c = 0; c < 20; c++) wp.push((c + 1) | 128, 1 | 2, 48 + (c % 12), 1);
  wp.push(0); for (let r = 1; r < 32; r++) wp.push(0);
  wd.setUint16(PAT, wp.length, true); wideIt.set(wp, PAT + 8);
  const wi = R.readTracked(wideIt.buffer), wix = R.readTracked(wideIt.buffer, { exact: true });
  check(wi.channels === 16 && wi.lost.length === 2 && /^The song is rearranged/.test(wi.lost[0]) && /^4 notes left out where more than 16 sounded at once/.test(wi.lost[1]) &&
    json(wix.lost) === json(wi.lost), 'IT: 20 notes at once on 20 channels: 16 kept, what is left out told to the user');
  // 20 channels taking turns (a note each, then off): packed onto fewer channels, nothing lost, each note with its pan
  const turn = (cellsAt) => {
    const b = I.slice(), bd = new DataView(b.buffer), q = [];
    for (let c = 0; c < 64; c++) b[0x40 + c] = c < 20 ? (c * 3) % 65 : 128 | 32;
    for (let r = 0; r < 32; r++) { for (const [c, n, vp] of cellsAt(r)) q.push((c + 1) | 128, n === 255 ? 1 | 4 : 1 | 2 | 4, n, ...(n === 255 ? [64] : [1, vp])); q.push(0); }
    bd.setUint16(PAT, q.length, true); b.set(q, PAT + 8); return b.buffer;
  };
  const tb = turn((r) => (r < 20 ? [[r, 60 + r, 64]] : []).concat(r && r <= 20 ? [[r - 1, 255]] : []));
  const tp = R.readTracked(tb), tpx = R.readTracked(tb, { exact: true });
  const tn = [], tpan = [];
  tp.patterns[0].cells.forEach((col) => col.forEach((c, r) => { if (c && c.note !== null) { tn.push(c.note); const pr = c.raw.find((x) => x[0] === R.CH.POSITION && r > 0); if (pr) tpan.push(pr[1]); } }));
  check(tp.channels < 16 && tp.lost.length === 1 && new RegExp(`^The song is rearranged .*20 channels are packed into ${tp.channels},`).test(tp.lost[0]) &&
    json(tn.sort((x, y) => x - y)) === json(Array.from({ length: 20 }, (_, k) => 60 + k)) &&
    tpan.length >= 19 && json(moduleNotes(tp, 4000)) === json(moduleNotes(tpx, 4000)),
    'IT: 20 channels taking turns packed onto fewer, every note kept with its channel\'s pan, best effort and exact alike');
  // 16 held notes, then at row 2 an echo of one of them and a new note: the echo is the one left out
  const eb = turn((r) => (r === 0 ? Array.from({ length: 16 }, (_, c) => [c, 60 + c, 64]) : r === 2 ? [[16, 60, 32], [17, 90, 64]] : []));
  const ep = R.readTracked(eb), row2 = ep.patterns[0].cells.map((col) => col[2]).filter((c) => c && c.note !== null).map((c) => c.note);
  check(ep.channels === 16 && json(row2) === json([90]) && /^1 note left out/.test(ep.lost[1] || ''),
    'IT: with all 16 channels sounding, a new note takes a channel and the echo is left out');
  for (const [sg, what] of [[it, 'IT best effort'], [itx, 'IT exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `${what}: written and read back stably`);
  }
}
// 11. the 6510, the C64 and SID tunes, made here
{
  // the processor: decimal mode and a few undocumented opcodes
  const run = (code, setup = () => {}) => {
    const mem = new Uint8Array(0x10000); mem.set(code, 0x200);
    const cpu = new R.Cpu6510((a) => mem[a], (a, v) => { mem[a] = v; });
    cpu.pc = 0x200; setup(cpu, mem);
    let cyc = 0; while (mem[cpu.pc] !== 0x00) cyc += cpu.step();
    return { cpu, mem, cyc };
  };
  const dec = run([0xF8, 0x18, 0xA9, 0x19, 0x69, 0x28, 0x85, 0x10, 0x38, 0xA9, 0x42, 0xE9, 0x15, 0x85, 0x11]);   // SED; 19+28; 42-15
  check(dec.mem[0x10] === 0x47 && dec.mem[0x11] === 0x27, '6510: decimal-mode ADC and SBC');
  const ill = run([0xA7, 0x20, 0xA9, 0x0F, 0x87, 0x21, 0xC7, 0x22, 0xA2, 0x0C, 0xCB, 0x02], (c, m) => { m[0x20] = 0x5A; m[0x22] = 0x10; });
  check(ill.cpu.x === (0x0F & 0x0C) - 2 && ill.mem[0x21] === (0x0F & 0x5A) && ill.mem[0x22] === 0x0F,
    '6510: LAX, SAX, DCP and SBX, undocumented, as the chip does them');
  const pg = run([0xA2, 0x01, 0xBD, 0xFF, 0x02]);   // LDX #1; LDA $02FF,X crosses a page
  check(pg.cyc === 2 + 5, '6510: an indexed read across a page takes a cycle more');

  // a PSID: four notes, a new one every four frames (gate off and on again in the same frame), looping
  const PAL = 985248, fn = (hz) => Math.round(hz * 16777216 / PAL), freqs = [261.6256, 329.6276, 391.9954, 523.2511].map(fn);
  const music = (load) => {
    const m = new Uint8Array(0x200);
    m.set([0xA9, 0x0F, 0x8D, 0x18, 0xD4, 0xA9, 0x09, 0x8D, 0x05, 0xD4, 0xA9, 0xF0, 0x8D, 0x06, 0xD4,
      0xA9, 0x00, 0x8D, 0x02, 0xD4, 0xA9, 0x08, 0x8D, 0x03, 0xD4, 0xA9, 0x00, 0x85, 0xFB, 0x85, 0xFC, 0x60], 0);   // init at +0
    const play = [0xC6, 0xFB, 0x10, 0x00, 0xA9, 0x03, 0x85, 0xFB, 0xA6, 0xFC,
      0xBD, 0x80, (load >> 8), 0x8D, 0x00, 0xD4, 0xBD, 0x84, (load >> 8), 0x8D, 0x01, 0xD4,
      0xA9, 0x40, 0x8D, 0x04, 0xD4, 0xA9, 0x41, 0x8D, 0x04, 0xD4, 0xE8, 0xE0, 0x04, 0xD0, 0x02, 0xA2, 0x00, 0x86, 0xFC, 0x60];
    play[3] = play.length - 1 - 4;                       // BPL to the RTS
    m.set(play, 0x20);                                   // play at +$20
    freqs.forEach((f, k) => { m[0x80 + k] = f & 0xFF; m[0x84 + k] = f >> 8; });
    return m;
  };
  const psid = ({ magic = 'PSID', init, play, data, load = 0x1000, name = 'Test tune' }) => {
    const h = new Uint8Array(0x7C), hd = new DataView(h.buffer);
    h.set(Buffer.from(magic), 0); hd.setUint16(4, 2); hd.setUint16(6, 0x7C); hd.setUint16(8, load);
    hd.setUint16(0x0A, init); hd.setUint16(0x0C, play); hd.setUint16(0x0E, 1); hd.setUint16(0x10, 1);
    h.set(Buffer.from(name), 0x16); h.set(Buffer.from('Tester'), 0x36); h.set(Buffer.from('2026 here'), 0x56); hd.setUint16(0x76, 0x14);
    const f = new Uint8Array(0x7C + data.length); f.set(h); f.set(data, 0x7C); return f.buffer;
  };
  const P = psid({ init: 0x1000, play: 0x1020, data: music(0x1000) });
  const head = R.readSidFile(P);
  check(R.isSid(new Uint8Array(P)) && head.init === 0x1000 && head.play === 0x1020 && head.name === 'Test tune' && !head.real && !head.ntsc,
    'SID: a PSID header read');
  const pb = R.readSid(P, { maxSeconds: 30 }), px = R.readSid(P, { maxSeconds: 30, exact: true });
  const colNotes = (s, ch, n) => s.patterns[s.order[0]].cells[ch].map((c, r) => (c && c.note !== null ? `${r}:${c.note}` : null)).filter(Boolean).slice(0, n);
  check(pb.channels === 3 && pb.ticksPerRow === 4 && json(colNotes(pb, 0, 4)) === json(['0:60', '1:64', '2:67', '3:72']) && pb.loop === 0 &&
    pb.order.length === 1 && pb.patterns[0].rows === 4, 'SID: best effort: a note every 4 frames on a row each, the 16-frame loop found');
  check(json(colNotes(px, 0, 4)) === json(['0:60', '4:64', '8:67', '12:72']) && json(moduleNotes(pb, 3000)) === json(moduleNotes(px, 3000)),
    'SID: exact import: one frame a row, the same notes at the same times as best effort');
  check(/^The song is rebuilt from what the tune wrote/.test(pb.lost[0]) && pb.instruments.length === 1 && pb.instruments[0].name === 'Pulse',
    'SID: always told it is rebuilt; one sound, one pulse instrument');
  // the same music as an RSID: init installs a raster interrupt that calls play once a frame
  const rd = music(0x1000);
  rd.set([0x20, 0x20, 0x10, 0xA9, 0x01, 0x8D, 0x19, 0xD0, 0x4C, 0x81, 0xEA], 0x100);   // IRQ: JSR play; ack; KERNAL exit
  rd.set([0x78, 0xA9, 0x00, 0x8D, 0x14, 0x03, 0xA9, 0x11, 0x8D, 0x15, 0x03, 0xA9, 0x7F, 0x8D, 0x0D, 0xDC, 0xAD, 0x0D, 0xDC,
    0xA9, 0x1B, 0x8D, 0x11, 0xD0, 0xA9, 0x80, 0x8D, 0x12, 0xD0, 0xA9, 0x01, 0x8D, 0x1A, 0xD0, 0x20, 0x00, 0x10, 0x58, 0x60], 0x140);
  const rb = R.readSid(psid({ magic: 'RSID', init: 0x1140, play: 0, data: rd }), { maxSeconds: 30 });
  check(R.readSidFile(psid({ magic: 'RSID', init: 0x1140, play: 0, data: rd })).real && json(moduleNotes(rb, 3000)) === json(moduleNotes(pb, 3000)),
    'SID: the same music as an RSID, on its own raster interrupt, gives the same notes');
  // samples through the volume register: a burst of 64 writes every 8 frames
  const dg = new Uint8Array(0x200);
  dg.set([0xA9, 0x00, 0x85, 0xFB, 0x60], 0);
  dg.set([0xC6, 0xFB, 0x10, 0x16, 0xA9, 0x07, 0x85, 0xFB, 0xA0, 0x00, 0xB9, 0x00, 0x11, 0x8D, 0x18, 0xD4,
    0xA2, 0x0A, 0xCA, 0xD0, 0xFD, 0xC8, 0xC0, 0x40, 0xD0, 0xF0, 0x60], 0x20);
  for (let k = 0; k < 64; k++) dg[0x100 + k] = (k * 5) & 15;
  const ds = R.readSid(psid({ init: 0x1000, play: 0x1020, data: dg }), { seconds: 4, exact: true });
  const hits = ds.order.flatMap((k) => ds.patterns[k].cells[3]).map((c, r) => (c && c.note === 60 ? r : -1)).filter((r) => r >= 0);
  check(ds.channels === 4 && ds.waves.length === 1 && ds.waves[0].format === 1 && ds.waves[0].frames > 200 && hits.length >= 20 &&
    hits.every((r, k) => !k || r - hits[k - 1] === 8), 'SID: volume-register samples rendered, one sample shared by every hit, a hit every 8 frames');
  for (const [sg, what] of [[pb, 'best effort'], [px, 'exact'], [ds, 'with samples']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `SID (${what}): written and read back stably`);
  }
  // the converter gives the same song
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.sid-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.sid'), new Uint8Array(P));
    const { execFileSync } = await import('child_process');
    execFileSync(process.execPath, [path.join(WEB, 'converters', 'sid2rsng.js'), path.join(tmp, 't.sid'), '-o', path.join(tmp, 't.rsng')], { stdio: 'pipe' });
    const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer);
    check(json(moduleNotes(cli, 3000)) === json(moduleNotes(pb, 3000)) && cli.name === 'Test tune' && cli.auth === 'Tester', 'sid2rsng.js: the same song from the command line');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 12. a VGM log of Mega Drive music, made here
{
  const colNotes = (s, ch, n) => s.patterns[s.order[0]].cells[ch].map((c, r) => (c && c.note !== null ? `${r}:${c.note}` : null)).filter(Boolean).slice(0, n);
  const YM = 7670453, fnumOf = (hz, block) => Math.round(hz * 144 * 2097152 / (YM * (1 << block)));
  const notes = [261.6256, 329.6276, 391.9954, 523.2511].map((hz) => fnumOf(hz, 4));
  const cmd = [], w = (...b) => cmd.push(...b), ym = (r, v) => w(0x52, r, v), wait = (n) => w(0x61, n & 0xFF, n >> 8);
  const ramp = Array.from({ length: 64 }, (_, k) => (128 + Math.round(100 * Math.sin(k / 3))) & 0xFF);
  w(0x67, 0x66, 0x00, 64, 0, 0, 0, ...ramp);            // the DAC's sample data
  ym(0xB0, 7);                                          // channel 1: algorithm 7, all four operators heard
  for (let slot = 0; slot < 4; slot++) { ym(0x30 + 4 * slot, 1); ym(0x40 + 4 * slot, slot === 3 ? 0 : 127); ym(0x50 + 4 * slot, 31); ym(0x60 + 4 * slot, 0); ym(0x80 + 4 * slot, 0x0F); }
  ym(0xB4, 0xC0); ym(0x2B, 0x80);                       // both speakers; the DAC on
  w(0x50, 0x80 | (428 & 15), 0x50, 428 >> 4, 0x50, 0x90);   // the first square: a note, full volume
  const loopAt = 0x40 + cmd.length;
  for (let f = 0; f < 16; f++) {
    let used = 0;
    if (f % 4 === 0) { const n = notes[f / 4]; ym(0x28, 0x00); ym(0xA4, (4 << 3) | (n >> 8)); ym(0xA0, n & 0xFF); ym(0x28, 0xF0); }
    if (f % 8 === 0) { w(0xE0, 0, 0, 0, 0); for (let k = 0; k < 64; k++) w(0x84); used = 256; }
    wait(735 - used);
  }
  w(0x66);
  const h = new Uint8Array(0x40), hd = new DataView(h.buffer);
  h.set(Buffer.from('Vgm '), 0); hd.setUint32(8, 0x150, true); hd.setUint32(0x0C, 3579545, true); hd.setUint32(0x18, 16 * 735, true);
  hd.setUint32(0x1C, loopAt - 0x1C, true); hd.setUint32(0x20, 16 * 735, true); hd.setUint32(0x24, 60, true);
  hd.setUint32(0x2C, YM, true); hd.setUint32(0x34, 0x0C, true);
  const V = new Uint8Array(0x40 + cmd.length); V.set(h); V.set(cmd, 0x40);
  hd.setUint32(4, V.length - 4, true); V.set(h.subarray(0, 8));
  const { gzipSync } = await import('zlib');
  const Z = new Uint8Array(gzipSync(V));
  check(R.isVgm(V) && R.isVgm(Z) && R.isGzip(Z) && same(R.gunzip(Z), V), 'VGM: a log and its gzipped copy recognised, unzipped to the same bytes');
  const vb = R.readVgm(V), vx = R.readVgm(V, { exact: true }), vz = R.readVgm(Z);
  check(vb.channels === 11 && vb.ticksPerRow === 4 && json(colNotes(vb, 0, 4)) === json(['0:60', '1:64', '2:67', '3:72']) && vb.loop === 0,
    'VGM: best effort: an FM note every 4 frames on a row each, the log\'s loop point the loop');
  check(json(colNotes(vx, 0, 4)) === json(['0:60', '4:64', '8:67', '12:72']) && json(moduleNotes(vb, 3000)) === json(moduleNotes(vx, 3000)),
    'VGM: exact import: one frame a row, the same notes at the same times as best effort');
  const fm = vb.instruments.find((x) => /^FM 1/.test(x.name));
  check(fm && fm.bytes[80] === 7 && fm.bytes[60 + 3] === 255 && fm.bytes[0 + 3] < 10 && fm.bytes[1] === 2,
    'VGM: the FM sound an instrument: its algorithm, the loud operator 4 and the quiet others, MUL 1 as ratio 2');
  const sq = vb.patterns[vb.order[0]].cells[6][0];
  check(sq && sq.note === Math.round(69 + 12 * Math.log2(3579545 / (32 * 428) / 440)) && vb.instruments[sq.inst].name === 'Square',
    'VGM: the SN76489\'s square a note on channel 7');
  const dh = vb.order.flatMap((k) => vb.patterns[k].cells[10]).map((c, r) => (c && c.note === 60 ? r : -1)).filter((r) => r >= 0);
  check(vb.waves.length === 1 && vb.waves[0].frames > 100 && dh.length >= 2 && dh.every((r, k) => !k || r - dh[k - 1] === 2),
    'VGM: the DAC\'s samples rendered, one shared by every hit, a hit every 8 frames');
  check(json(moduleNotes(vz, 3000)) === json(moduleNotes(vb, 3000)) && /^The song is rebuilt/.test(vb.lost[0]), 'VGM: the gzipped log gives the same song; always told it is rebuilt');
  for (const [sg, what] of [[vb, 'best effort'], [vx, 'exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `VGM (${what}): written and read back stably`);
  }
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.vgm-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.vgz'), Z);
    const { execFileSync } = await import('child_process');
    execFileSync(process.execPath, [path.join(WEB, 'converters', 'vgm2rsng.js'), path.join(tmp, 't.vgz'), '-o', path.join(tmp, 't.rsng')], { stdio: 'pipe' });
    const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer);
    check(json(moduleNotes(cli, 3000)) === json(moduleNotes(vb, 3000)), 'vgm2rsng.js: the same song from the command line');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 13. VGM logs of the other FM chips (src/fm.js), made here
{
  const colNotes = (s, ch, n) => s.patterns[s.order[0]].cells[ch].map((c, r) => (c && c.note !== null ? `${r}:${c.note}` : null)).filter(Boolean).slice(0, n);
  const allNotes = (s) => moduleNotes(s, 1e9).flat();
  const fmLog = (clocks, build) => {            // a VGM 1.71 log: build({ w, frame, loop }), a frame a 1/60 s wait
    const cmd = [], st = { frames: 0, loopAt: -1, loopFrame: 0 };
    build({ w: (...b) => cmd.push(...b), frame: () => { cmd.push(0x62); st.frames++; }, loop: () => { st.loopAt = cmd.length; st.loopFrame = st.frames; } });
    cmd.push(0x66);
    const V = new Uint8Array(0x100 + cmd.length), hd = new DataView(V.buffer);
    V.set(Buffer.from('Vgm '), 0); hd.setUint32(4, V.length - 4, true); hd.setUint32(8, 0x171, true); hd.setUint32(0x34, 0x100 - 0x34, true);
    hd.setUint32(0x18, st.frames * 735, true); hd.setUint32(0x24, 60, true);
    if (st.loopAt >= 0) { hd.setUint32(0x1C, 0x100 + st.loopAt - 0x1C, true); hd.setUint32(0x20, (st.frames - st.loopFrame) * 735, true); }
    for (const [o, c] of clocks) hd.setUint32(o, c, true);
    V.set(cmd, 0x100);
    return V;
  };
  const stable = (sg, what) => { const out = R.writeSong(sg); check(same(R.writeSong(R.readSong(out.buffer)), out), `${what}: written and read back stably`); };
  // YM2151: channel 1 on algorithm 7, KC 4A (A4) and on, a note every 4 frames from the loop point
  const opm = fmLog([[0x30, 3579545]], ({ w, frame, loop }) => {
    const r = (a, v) => w(0x54, a, v);
    r(0x20, 0xC7);
    for (let s = 0; s < 4; s++) { r(0x40 + 8 * s, 1); r(0x60 + 8 * s, s === 3 ? 0 : 127); r(0x80 + 8 * s, 31); r(0xA0 + 8 * s, 0); r(0xC0 + 8 * s, s === 0 ? 0x40 : 0); r(0xE0 + 8 * s, 0x0F); }
    loop();
    for (let f = 0; f < 16; f++) {
      if (f % 4 === 0) { r(0x08, 0); r(0x28, [0x4A, 0x4E, 0x54, 0x5A][f / 4]); r(0x30, 0); r(0x08, 0x78); }
      frame();
    }
  });
  const mb = R.readVgm(opm), mx = R.readVgm(opm, { exact: true }), mi = mb.instruments.find((x) => /^YM2151/.test(x.name));
  check(mb.channels === 1 && mb.ticksPerRow === 4 && json(colNotes(mb, 0, 4)) === json(['0:69', '1:72', '2:76', '3:81']) && mb.loop === 0,
    'VGM YM2151: KC 4A is A4, a note every 4 frames on a row each, only the channel used, the loop point the loop');
  check(json(moduleNotes(mb, 3000)) === json(moduleNotes(mx, 3000)), 'VGM YM2151: exact import plays the same notes at the same times');
  check(mi && mi.bytes[80] === 7 && mi.bytes[63] === 255 && mi.bytes[3] < 10 && mi.bytes[41] === 2 && mi.bytes[1] === 3 && (mi.bytes[2] << 24 >> 24) === -102,
    'VGM YM2151: the sound an instrument: algorithm 7, C2 loud, MUL 1 as ratio 2, DT2 1 as ratio 3 less 102 cents');
  check(!mb.lost.some((l) => /YM2151/.test(l)), 'VGM YM2151: not listed as left out');
  stable(mb, 'VGM YM2151');
  // YM2413 with an SN76489 (Master System): ROM violin on channel 1, its own tone on 2, the bass drum in rhythm mode
  const opll = fmLog([[0x0C, 3579545], [0x10, 3579545]], ({ w, frame, loop }) => {
    const r = (a, v) => w(0x51, a, v), fn = [[172, 4], [217, 4], [258, 4], [172, 5]];
    w(0x50, 0x80 | (428 & 15), 0x50, 428 >> 4, 0x50, 0x90);
    r(0x00, 0x02); r(0x02, 0x10); r(0x04, 0xF0); r(0x05, 0xF0); r(0x06, 0x0F); r(0x07, 0x0F);   // the own tone: modulator MULT 2
    r(0x30, 0x10); r(0x31, 0x00); r(0x16, 172); r(0x26, 4 << 1); r(0x36, 0); r(0x0E, 0x20);
    loop();
    for (let f = 0; f < 16; f++) {
      if (f % 4 === 0) { const [n, b] = fn[f / 4]; r(0x20, b << 1 | n >> 8); r(0x10, n & 255); r(0x20, 0x10 | b << 1 | n >> 8); }
      if (f === 4) { r(0x11, 172); r(0x21, 0x10 | 4 << 1); }
      if (f % 8 === 0) { r(0x0E, 0x20); r(0x0E, 0x30); }
      frame();
    }
  });
  const lb = R.readVgm(opll), vio = lb.instruments.find((x) => x.name === 'YM2413 Violin'), own = lb.instruments.find((x) => x.name === 'YM2413 Own tone');
  const bd = lb.order.flatMap((k) => lb.patterns[k].cells[6]).map((c, r) => (c && c.note !== null ? r : -1)).filter((r) => r >= 0);
  check(lb.channels === 7 && json(colNotes(lb, 4, 4)) === json(['0:60', '1:64', '2:67', '3:72']) && lb.loop === 0 && colNotes(lb, 0, 1)[0] === '0:' + Math.round(69 + 12 * Math.log2(3579545 / (32 * 428) / 440)),
    'VGM YM2413: the SN76489 on channels 1-4, the YM2413\'s notes on 5 at the nearest pitch, the loop point the loop');
  check(vio && vio.bytes[80] === 4 && vio.bytes[1] === 2 && vio.bytes[7] === 255 && vio.bytes[23] === 255 && own && own.bytes[1] === 4,
    'VGM YM2413: ROM violin as 2-op FM (MULT 1, feedback 7, volume 0 loud); the own tone from registers 0-7 (MULT 2)');
  check(bd.length === 2 && bd[1] - bd[0] === 2 && lb.instruments[lb.patterns[lb.order[0]].cells[6][bd[0]].inst].name === 'YM2413 Bass drum',
    'VGM YM2413: rhythm mode\'s bass drum on a channel of its own, every 8 frames');
  stable(lb, 'VGM YM2413');
  // YM3812 and the same writes to a Y8950: WSE lets the carrier play wave 1 on the OPL2 only
  const oplMusic = (cmd) => ({ w, frame, loop }) => {
    const r = (a, v) => w(cmd, a, v), fn = [[580, 4], [345, 5], [435, 5], [580, 5]];
    r(0x01, 0x20); r(0x20, 1); r(0x23, 1); r(0x40, 0x10); r(0x43, 0); r(0x60, 0xF0); r(0x63, 0xF0); r(0x80, 0x0F); r(0x83, 0x0F);
    r(0xE3, 1); r(0xC0, 0x0E);
    loop();
    for (let f = 0; f < 16; f++) {
      if (f % 4 === 0) { const [n, b] = fn[f / 4]; r(0xB0, b << 2 | n >> 8); r(0xA0, n & 255); r(0xB0, 0x20 | b << 2 | n >> 8); }
      frame();
    }
  };
  const o2 = R.readVgm(fmLog([[0x50, 3579545]], oplMusic(0x5A))), y8 = R.readVgm(fmLog([[0x58, 3579545]], oplMusic(0x5C)));
  const i2 = o2.instruments.find((x) => /^YM3812/.test(x.name)), i8 = y8.instruments.find((x) => /^Y8950/.test(x.name));
  check(o2.channels === 1 && json(colNotes(o2, 0, 4)) === json(['0:69', '1:72', '2:76', '3:81']) && o2.loop === 0 && json(moduleNotes(o2, 3000)) === json(moduleNotes(y8, 3000)),
    'VGM YM3812 and Y8950: F-number and block to the nearest note, the loop point the loop, both the same notes');
  check(i2 && i2.bytes[80] === 4 && i2.bytes[7] === 255 && i2.bytes[20] === 7 && i8 && i8.bytes[20] === 0,
    'VGM YM3812: 2-op FM, feedback 7, the carrier on half sine (WSE); the Y8950 has only the sine');
  stable(o2, 'VGM YM3812');
  // YMF262: OPL3 mode, channels 1 and 4 as one 4-op voice, 17 voices in all, one after another, then all at once
  const chans = [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  const opl3 = fmLog([[0x5C, 14318180]], ({ w, frame }) => {
    const r = (ch, a, v) => w(ch >= 9 ? 0x5F : 0x5E, a, v), MOD = [0, 1, 2, 8, 9, 10, 16, 17, 18];
    w(0x5F, 0x05, 0x01); w(0x5F, 0x04, 0x01);
    for (let ch = 0; ch < 18; ch++) {
      const m = MOD[ch % 9];
      for (const s of [m, m + 3]) { r(ch, 0x20 + s, 1); r(ch, 0x40 + s, s === m && ch !== 0 && ch !== 3 ? 0x10 : 0); r(ch, 0x60 + s, 0xF0); r(ch, 0x80 + s, 0x0F); }
      r(ch, 0xC0 + ch % 9, 0x30); r(ch, 0xA0 + ch % 9, 580 & 255);
    }
    const key = (ch, on) => r(ch, 0xB0 + ch % 9, (on ? 0x20 : 0) | 4 << 2 | 580 >> 8);
    for (let f = 0; f < 24; f++) {
      if (f < 17) key(chans[f], true);
      if (f > 0 && f <= 17) key(chans[f - 1], false);
      if (f === 20) chans.forEach((ch) => key(ch, true));
      frame();
    }
  });
  const o3 = R.readVgm(opl3), n3 = allNotes(o3), four = o3.instruments.find((x) => /^YMF262 4-op/.test(x.name));
  check(o3.channels === 16 && n3.length === 17 + 16 && n3.every((x) => /:69$/.test(x)),
    'VGM YMF262: 17 voices packed onto 16 channels, every note kept but the one with no channel left');
  check(o3.lost.some((l) => /17 channels are packed onto 16.*one note is cut short/.test(l)), 'VGM YMF262: the packing and the cut note told');
  check(four && four.bytes[80] === 0 && [0, 20, 40, 60].every((o) => four.bytes[o + 3] === 255), 'VGM YMF262: channels 1 and 4 as one 4-op FM voice (algorithm 0)');
  stable(o3, 'VGM YMF262');
}
// 14. NES music: an NSF, an NSFe and a VGM log of the NES APU, made here
{
  const NTSC = 1789773, hzs = [261.6256, 329.6276, 391.9954, 523.2511];
  const pp = hzs.map((f) => Math.round(NTSC / (16 * f)) - 1), tp = hzs.map((f) => Math.round(NTSC / (32 * f)) - 1);
  const dmcBytes = Array.from({ length: 17 }, (_, k) => (k < 8 ? 0xFF : 0x00));
  const rom = new Uint8Array(0x4100);
  const sta = (a) => [0x8D, a & 0xFF, a >> 8], lda = (v) => [0xA9, v];
  rom.set([...lda(0x0F), ...sta(0x4015), ...lda(0xBF), ...sta(0x4000), ...lda(0x08), ...sta(0x4001), ...lda(0xFF), ...sta(0x4008),
    ...lda(0x02), ...sta(0x400C), ...lda(0x05), ...sta(0x400E), ...lda(0x0F), ...sta(0x4010), ...lda(0x00), ...sta(0x4012),
    ...lda(0x01), ...sta(0x4013), ...lda(0), 0x85, 0x00, 0x85, 0x01, 0x60], 0);           // init at $8000
  const play = [0xC6, 0x00, 0x10, 0x00, ...lda(3), 0x85, 0x00, 0xA6, 0x01,
    0xBD, 0x00, 0x81, ...sta(0x4002), 0xBD, 0x04, 0x81, ...sta(0x4003), 0xBD, 0x08, 0x81, ...sta(0x400A), 0xBD, 0x0C, 0x81, ...sta(0x400B),
    ...lda(0x08), ...sta(0x400F), 0x8A, 0x29, 0x01, 0xD0, 0x05, ...lda(0x1F), ...sta(0x4015),
    0xE8, 0xE0, 0x04, 0xD0, 0x02, 0xA2, 0x00, 0x86, 0x01, 0x60];
  play[3] = play.length - 4 - 1;                         // BPL to the RTS
  rom.set(play, 0x40);                                   // play at $8040
  pp.forEach((p, k) => { rom[0x100 + k] = p & 0xFF; rom[0x104 + k] = (p >> 8) | 0x08; });
  tp.forEach((p, k) => { rom[0x108 + k] = p & 0xFF; rom[0x10C + k] = (p >> 8) | 0x08; });
  rom.set(dmcBytes, 0x4000);                             // the DMC's sample at $C000
  const h = new Uint8Array(0x80), hd = new DataView(h.buffer);
  h.set(Buffer.from('NESM\x1A'), 0); h[5] = 1; h[6] = 2; h[7] = 1; hd.setUint16(8, 0x8000, true); hd.setUint16(0x0A, 0x8000, true);
  hd.setUint16(0x0C, 0x8040, true); h.set(Buffer.from('Test tune'), 0x0E); h.set(Buffer.from('Tester'), 0x2E); h.set(Buffer.from('2026 here'), 0x4E);
  hd.setUint16(0x6E, 16639, true);
  const N = new Uint8Array(0x80 + rom.length); N.set(h); N.set(rom, 0x80);
  const head = R.readNsfFile(N);
  check(R.isNsf(N) && head.init === 0x8000 && head.play === 0x8040 && head.songs === 2 && head.name === 'Test tune' && !head.pal && !head.banks,
    'NSF: the header read');
  const colNotes = (s, ch, n) => s.patterns[s.order[0]].cells[ch].map((c, r) => (c && c.note !== null ? `${r}:${c.note}` : null)).filter(Boolean).slice(0, n);
  const nb = R.readNsf(N, { maxSeconds: 30 }), nx = R.readNsf(N, { maxSeconds: 30, exact: true });
  const four = json(['0:60', '1:64', '2:67', '3:72']);
  check(nb.channels === 5 && nb.ticksPerRow === 4 && json(colNotes(nb, 0, 4)) === four && json(colNotes(nb, 2, 4)) === four &&
    nb.loop === 0 && nb.patterns[nb.order[0]].rows === 4, 'NSF: best effort: pulse and triangle notes every 4 frames, a row each, the 16-frame loop found');
  check(json(colNotes(nx, 0, 4)) === json(['0:60', '4:64', '8:67', '12:72']) && json(moduleNotes(nb, 3000)) === json(moduleNotes(nx, 3000)),
    'NSF: exact import: one frame a row, the same notes at the same times as best effort');
  const insOf = (s, ch) => s.patterns[s.order[0]].cells[ch].filter((c) => c && c.inst !== null).map((c) => s.instruments[c.inst].name);
  check(colNotes(nb, 3, 8).length === 4 && insOf(nb, 0)[0] === 'Pulse 50%' && insOf(nb, 2)[0] === 'Triangle' && insOf(nb, 3)[0] === 'Noise (envelope)',
    'NSF: the noise struck by its envelope restarts; the sounds named by duty, wave and envelope');
  const dh = nx.order.flatMap((k) => nx.patterns[k].cells[4]).map((c, r) => (c && c.note === 60 ? r : -1)).filter((r) => r >= 0);
  check(nx.waves.length === 1 && nx.waves[0].frames === 17 * 8 && nx.waves[0].rate === Math.round(NTSC / 54) && dh.length >= 2 && dh.every((r, k) => !k || r - dh[k - 1] === 8),
    'NSF: the DMC\'s sample rendered from its deltas, one shared by every hit, a hit every 8 frames');
  check(/^The song is rebuilt from what the tune wrote to the NES APU/.test(nb.lost[0]) && /song 2 of 2/.test(R.readNsf(N, { song: 2, seconds: 1 }).notes[0]),
    'NSF: always told it is rebuilt; a song picked by number');
  for (const [sg, what] of [[nb, 'best effort'], [nx, 'exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `NSF (${what}): written and read back stably`);
  }
  // the same tune as an NSFe
  const chunk = (id, data) => { const c = new Uint8Array(8 + data.length); new DataView(c.buffer).setUint32(0, data.length, true); c.set(Buffer.from(id), 4); c.set(data, 8); return c; };
  const info = new Uint8Array(10); new DataView(info.buffer).setUint16(0, 0x8000, true); new DataView(info.buffer).setUint16(2, 0x8000, true);
  new DataView(info.buffer).setUint16(4, 0x8040, true); info[8] = 1;
  const E = Uint8Array.from([...Buffer.from('NSFE'), ...chunk('INFO', info), ...chunk('DATA', rom), ...chunk('auth', Buffer.from('Test tune\0Tester\0\0\0')), ...chunk('NEND', [])]);
  const ne = R.readNsf(E, { maxSeconds: 30 });
  check(R.isNsfe(E) && ne.name === 'Test tune' && ne.auth === 'Tester' && json(moduleNotes(ne, 3000)) === json(moduleNotes(nb, 3000)), 'NSFe: the same tune gives the same song');
  // a VGM log of the NES APU playing the same: writes each frame, the DMC's sample in a RAM data block
  const cmd = [], w = (...b) => cmd.push(...b), apu = (r, v) => w(0xB4, r, v);
  w(0x67, 0x66, 0xC2, 19, 0, 0, 0, 0x00, 0xC0, ...dmcBytes);
  for (const [r, v] of [[0x15, 0x0F], [0, 0xBF], [1, 0x08], [8, 0xFF], [0x0C, 0x02], [0x0E, 0x05], [0x10, 0x0F], [0x12, 0], [0x13, 1]]) apu(r, v);
  const loopAt = 0x100 + cmd.length;
  for (let f = 0; f < 16; f++) {
    if (f % 4 === 0) {
      const k = f / 4;
      apu(2, pp[k] & 0xFF); apu(3, (pp[k] >> 8) | 8); apu(0x0A, tp[k] & 0xFF); apu(0x0B, (tp[k] >> 8) | 8); apu(0x0F, 8);
      if (f % 8 === 0) apu(0x15, 0x1F);
    }
    w(0x62);
  }
  w(0x66);
  const V = new Uint8Array(0x100 + cmd.length), vd = new DataView(V.buffer);
  V.set(Buffer.from('Vgm '), 0); vd.setUint32(4, V.length - 4, true); vd.setUint32(8, 0x161, true); vd.setUint32(0x18, 16 * 735, true);
  vd.setUint32(0x1C, loopAt - 0x1C, true); vd.setUint32(0x20, 16 * 735, true); vd.setUint32(0x24, 60, true); vd.setUint32(0x34, 0x100 - 0x34, true);
  vd.setUint32(0x84, NTSC, true); V.set(cmd, 0x100);
  const vb = R.readVgm(V), vx = R.readVgm(V, { exact: true });
  check(vb.channels === 5 && vb.ticksPerRow === 4 && json(colNotes(vb, 0, 4)) === four && json(colNotes(vb, 2, 4)) === four && vb.loop === 0 &&
    /NES APU/.test(vb.notes[0]), 'VGM (NES APU): pulse and triangle notes on a grid, the log\'s loop point the loop');
  const vh = vx.order.flatMap((k) => vx.patterns[k].cells[4]).map((c, r) => (c && c.note === 60 ? r : -1)).filter((r) => r >= 0);
  check(vx.waves.length === 1 && vx.waves[0].frames === 17 * 8 && vh.length >= 2 && vh.every((r, k) => !k || r - vh[k - 1] === 8) &&
    json(moduleNotes(vb, 3000)) === json(moduleNotes(vx, 3000)), 'VGM (NES APU): the DMC\'s sample from the RAM block, a hit every 8 frames; exact the same notes');
  const out = R.writeSong(vb);
  check(same(R.writeSong(R.readSong(out.buffer)), out), 'VGM (NES APU): written and read back stably');
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.nsf-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.nsf'), N);
    const { execFileSync } = await import('child_process');
    execFileSync(process.execPath, [path.join(WEB, 'converters', 'nsf2rsng.js'), path.join(tmp, 't.nsf'), '-o', path.join(tmp, 't.rsng')], { stdio: 'pipe' });
    const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer);
    check(json(moduleNotes(cli, 3000)) === json(moduleNotes(nb, 3000)) && cli.name === 'Test tune' && cli.auth === 'Tester', 'nsf2rsng.js: the same song from the command line');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 15. the SM83, Game Boy GBS files and VGM logs of the Game Boy, made here
{
  // the processor: flags, DAA, the CB opcodes, the stack, cycles, interrupts
  const run = (code, setup = () => {}, steps = 1000) => {
    const mem = new Uint8Array(0x10000); mem.set(code, 0x100);
    const cpu = new R.Sm83((a) => mem[a], (a, v) => { mem[a] = v; });
    setup(cpu, mem);
    let cyc = 0;
    for (let n = 0; n < steps && mem[cpu.pc] !== 0x10 && !cpu.locked; n++) cyc += cpu.step();   // up to a STOP
    return { cpu, mem, cyc };
  };
  const add = run([0x3E, 0x3A, 0xC6, 0xC6, 0xEA, 0x00, 0xC0, 0xF5, 0xC1, 0x79, 0xEA, 0x01, 0xC0]);   // 3A+C6, flags via PUSH AF
  check(add.mem[0xC000] === 0x00 && add.mem[0xC001] === 0xB0, 'SM83: ADD sets Z, H and C; PUSH AF keeps the low flag bits 0');
  const daa = run([0x3E, 0x19, 0xC6, 0x28, 0x27, 0x47, 0x3E, 0x42, 0xD6, 0x15, 0x27]);              // 19+28, 42-15 in BCD
  check(daa.cpu.b === 0x47 && daa.cpu.a === 0x27, 'SM83: DAA after ADD and SUB');
  const cb = run([0x3E, 0x8F, 0xCB, 0x37, 0x47, 0xCB, 0x7F, 0xCB, 0x27, 0xCB, 0x1F, 0xCB, 0xC9, 0xCB, 0x86], (c) => { c.l = 0x80; c.h = 0xC0; });
  check(cb.cpu.b === 0xF8 && cb.cpu.a === 0xF8 && (cb.cpu.c & 2) === 2 && cb.mem[0xC080] === 0, 'SM83: SWAP, BIT, SLA, RR, SET and RES (HL)');
  const sp = run([0x31, 0xF8, 0xFF, 0xE8, 0x08, 0xF8, 0xFE, 0x08]);                                // LD SP; ADD SP,+8; LD HL,SP-2
  check(sp.cpu.sp === 0x0000 && sp.cpu.hl === 0xFFFE && sp.cpu.f === 0x00, 'SM83: ADD SP and LD HL,SP+e with their half and full carries');
  const cyc = run([0x01, 0x34, 0x12, 0xCD, 0x09, 0x01, 0x18, 0x02, 0x00, 0xC9, 0x10]);              // LD BC; CALL; JR; RET
  check(cyc.cyc === 12 + 24 + 16 + 12 && cyc.cpu.pc === 0x10A, 'SM83: CALL, RET and JR take their cycles');
  const irq = run([0xFB, 0x00, 0x76, 0x00, 0x10], (c, m) => { c.ie = 4; c.iflag = 4; m.set([0x3E, 0x55, 0xD9], 0x50); });
  check(irq.cpu.a === 0x55 && irq.cpu.ime && !irq.cpu.iflag, 'SM83: EI, then the timer interrupt at $50, RETI back');
  check(run([0xDD]).cpu.locked === 0xDE, 'SM83: an opcode the chip does not have locks it up');

  // a GBS file: every 4 frames, a note on each channel; channel 1 steps through four notes, so it loops every 16
  const pf = (hz) => Math.round(2048 - 131072 / hz), freqs = [261.6256, 329.6276, 391.9954, 523.2511].map(pf);
  const wave = [0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF, 0xFE, 0xDC, 0xBA, 0x98, 0x76, 0x54, 0x32, 0x10];
  const gbs = ({ tac = 0, tma = 0 } = {}) => {
    const code = new Uint8Array(0xE0), h = new Uint8Array(0x70);
    code.set([0x3E, 0x80, 0xE0, 0x26, 0x3E, 0x77, 0xE0, 0x24, 0x3E, 0xBD, 0xE0, 0x25,       // init: on, full volume, panning
      0x21, 0xC0, 0x04, 0x0E, 0x30, 0x2A, 0xE2, 0x0C, 0x79, 0xFE, 0x40, 0x20, 0xF8,          // wave RAM from $04C0
      0xAF, 0xEA, 0x00, 0xC0, 0xEA, 0x01, 0xC0, 0xC9], 0);
    code.set([0x21, 0x00, 0xC0, 0x7E, 0x34, 0xE6, 0x03, 0xC0,                                // play: every 4th call
      0xFA, 0x01, 0xC0, 0x5F, 0x3C, 0xE6, 0x03, 0xEA, 0x01, 0xC0, 0x16, 0x00, 0x21, 0xD0, 0x04, 0x19,
      0xAF, 0xE0, 0x10, 0x3E, 0x80, 0xE0, 0x11, 0x3E, 0xF3, 0xE0, 0x12, 0x7E, 0xE0, 0x13,    // 1: 50%, fading
      0x2C, 0x2C, 0x2C, 0x2C, 0x7E, 0xF6, 0x80, 0xE0, 0x14,
      0x3E, 0x40, 0xE0, 0x16, 0x3E, 0xA0, 0xE0, 0x17, 0x3E, 0xD6, 0xE0, 0x18, 0x3E, 0x86, 0xE0, 0x19,   // 2: 25%, level
      0x3E, 0x80, 0xE0, 0x1A, 0x3E, 0x20, 0xE0, 0x1C, 0x3E, 0x05, 0xE0, 0x1D, 0x3E, 0x87, 0xE0, 0x1E,   // 3: the wave
      0x3E, 0xF1, 0xE0, 0x21, 0x3E, 0x3A, 0xE0, 0x22, 0x3E, 0x80, 0xE0, 0x23, 0xC9], 0x40);              // 4: periodic noise
    code.set(wave, 0xC0);
    freqs.forEach((f, k) => { code[0xD0 + k] = f & 0xFF; code[0xD4 + k] = f >> 8; });
    h.set(Buffer.from('GBS'), 0); h.set([1, 2, 1, 0x00, 0x04, 0x00, 0x04, 0x40, 0x04, 0xFE, 0xFF, tma, tac], 3);
    h.set(Buffer.from('Test tune'), 0x10); h.set(Buffer.from('Tester'), 0x30); h.set(Buffer.from('2026 here'), 0x50);
    const f = new Uint8Array(0x70 + code.length); f.set(h); f.set(code, 0x70); return f.buffer;
  };
  const G = gbs(), gh = R.readGbsFile(G);
  check(R.isGbs(new Uint8Array(G)) && gh.load === 0x400 && gh.init === 0x400 && gh.play === 0x440 && gh.songs === 2 && gh.name === 'Test tune',
    'GBS: the header read');
  const gb = R.readGbs(G, { maxSeconds: 30 }), gx = R.readGbs(G, { maxSeconds: 30, exact: true });
  const colNotes = (s, ch, n) => s.patterns[s.order[0]].cells[ch].map((c, r) => (c && c.note !== null ? `${r}:${c.note}` : null)).filter(Boolean).slice(0, n);
  check(gb.channels === 4 && gb.ticksPerRow === 4 && json(colNotes(gb, 0, 4)) === json(['0:60', '1:64', '2:67', '3:72']) && gb.loop === 0 &&
    gb.order.length === 1 && gb.patterns[0].rows === 4, 'GBS: best effort: a note every 4 frames on a row each, the 16-frame loop found');
  check(json(colNotes(gx, 0, 4)) === json(['0:60', '4:64', '8:67', '12:72']) && json(moduleNotes(gb, 3000)) === json(moduleNotes(gx, 3000)),
    'GBS: exact import: one frame a row, the same notes at the same times as best effort');
  const cellAt = (s, ch) => s.patterns[s.order[0]].cells[ch][0], insOf = (s, ch) => s.instruments[cellAt(s, ch).inst];
  const i1 = insOf(gb, 0), i2 = insOf(gb, 1), i3 = insOf(gb, 2), i4 = insOf(gb, 3);
  check(i1.bytes[20] === 3 && R.getField(i1.bytes, 24, 'u16') === 32768 && i1.bytes[23] === 255 && i1.bytes[34] === 0 && i1.bytes[33] > 0 &&
    i2.bytes[20] === 3 && R.getField(i2.bytes, 24, 'u16') === 49152 && i2.bytes[23] === 170 && i2.bytes[34] === 255,
  'GBS: the pulses: duty as width, the fading and the level envelope');
  const w3 = gb.waves[R.getU32(i3.bytes, 36)], w4 = gb.waves[R.getU32(i4.bytes, 36)];
  check(i3.bytes[20] === R.WAVE_TABLE && w3.steps.length === 32 && w3.steps[0] === -32767 && w3.steps[15] === 32767 && w3.steps[31] === -32767 &&
    cellAt(gb, 2).note === 60, 'GBS: the wave channel a 32-step wavetable of wave RAM, at its pitch');
  check(i4.bytes[20] === R.WAVE_TABLE && w4.steps.length === 127 && gb.waves.length === 2 && cellAt(gb, 3).note === Math.round(69 + 12 * Math.log2(16384 / 127 / 440)),
    'GBS: periodic noise a wavetable of the 7-bit LFSR, at its pitch');
  const raw = (ch) => cellAt(gb, ch).raw.map((x) => Array.from(x).join(','));
  check(cellAt(gb, 1).raw.length && raw(1).includes('11,129,0') && raw(2).includes('11,127,0') && !raw(0).some((x) => x.startsWith('11,')),
    'GBS: NR51: channel 2 on the left, 3 on the right, 1 in the middle');
  check(/^The song is rebuilt from what the music wrote/.test(gb.lost[0]) && /Game Boy GBS file, song 1 of 2/.test(gb.notes[0]), 'GBS: always told it is rebuilt, and which song');
  const gt = R.readGbs(gbs({ tac: 4, tma: 0 }), { seconds: 2 });
  check(/ 16\.00 ticks a second \(the timer\)/.test(gt.notes[0]), 'GBS: a timer-driven file plays at TAC\'s rate over 256 - TMA');
  for (const [sg, what] of [[gb, 'best effort'], [gx, 'exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `GBS (${what}): written and read back stably`);
  }
  // the same writes as a VGM log of the Game Boy, a frame apart, looping
  const cmd = [], w = (...b) => cmd.push(...b), dmg = (r, v) => w(0xB3, r - 0xFF10, v), wait = (n) => w(0x61, n & 0xFF, n >> 8);
  dmg(0xFF26, 0x80); dmg(0xFF24, 0x77); dmg(0xFF25, 0xBD); wave.forEach((b, k) => dmg(0xFF30 + k, b));
  const loopAt = 0x100 + cmd.length, frame = 44100 * 70224 / 4194304;
  let at = 0;
  for (let f = 0; f < 16; f++) {
    if (f % 4 === 0) {
      const n = freqs[f / 4];
      dmg(0xFF10, 0); dmg(0xFF11, 0x80); dmg(0xFF12, 0xF3); dmg(0xFF13, n & 0xFF); dmg(0xFF14, 0x80 | n >> 8);
      dmg(0xFF1A, 0x80); dmg(0xFF1C, 0x20); dmg(0xFF1D, 0x05); dmg(0xFF1E, 0x87);
    }
    const next = Math.round((f + 1) * frame);
    wait(next - at); at = next;
  }
  w(0x66);
  const h = new Uint8Array(0x100), hd = new DataView(h.buffer);
  h.set(Buffer.from('Vgm '), 0); hd.setUint32(8, 0x161, true); hd.setUint32(0x18, at, true);
  hd.setUint32(0x1C, loopAt - 0x1C, true); hd.setUint32(0x20, at, true); hd.setUint32(0x34, 0x100 - 0x34, true); hd.setUint32(0x80, 4194304, true);
  const V = new Uint8Array(0x100 + cmd.length); V.set(h); V.set(cmd, 0x100); new DataView(V.buffer).setUint32(4, V.length - 4, true);
  const vb = R.readVgm(V);
  check(vb.channels === 4 && vb.ticksPerRow === 4 && json(colNotes(vb, 0, 4)) === json(['0:60', '1:64', '2:67', '3:72']) && vb.loop === 0 &&
    cellAt(vb, 2).note === 60 && vb.waves.length === 1 && same(vb.waves[0].steps, w3.steps) && /Game Boy frame/.test(vb.notes[0]),
  'VGM: a log of the Game Boy: the same notes, wave and loop as the GBS file, read once a frame');
  // the converter gives the same song
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.gbs-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.gbs'), new Uint8Array(G));
    const { execFileSync } = await import('child_process');
    execFileSync(process.execPath, [path.join(WEB, 'converters', 'gbs2rsng.js'), path.join(tmp, 't.gbs'), '-o', path.join(tmp, 't.rsng')], { stdio: 'pipe' });
    const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer);
    check(json(moduleNotes(cli, 3000)) === json(moduleNotes(gb, 3000)) && cli.name === 'Test tune' && cli.auth === 'Tester', 'gbs2rsng.js: the same song from the command line');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 16. the AY-3-8910 / YM2149, made here: a VGM log, YM files (plain and in LHA archives), a PT3 module
{
  const rowsOf = (s, ch) => { const r = []; let base = 0; for (const k of s.order) { s.patterns[k].cells[ch].forEach((c, i) => { if (c && c.note !== null) r.push(`${base + i}:${c.note}`); }); base += s.patterns[k].rows; } return r; };
  const loopRow = (s) => s.order.slice(0, s.loop).reduce((n, k) => n + s.patterns[k].rows, 0);
  const instOf = (s, ch) => { for (const k of s.order) for (const c of s.patterns[k].cells[ch]) if (c && c.inst !== null && c.inst !== undefined) return s.instruments[c.inst].name; return null; };
  const midi = (hz) => Math.round(69 + 12 * Math.log2(hz / 440));
  const stable = (sg, what) => { const out = R.writeSong(sg); check(same(R.writeSong(R.readSong(out.buffer)), out), `${what}: written and read back stably`); };
  // the music: square A plays C4 E4 G4 C5 every 8 frames, falling a step a frame; B a buzzer at 110 Hz (envelope 8, no tone or noise)
  const ayFrames = (clock, n, extra = () => {}) => Array.from({ length: n }, (_, f) => {
    const r = new Array(16).fill(0), p = Math.round(clock / (16 * 440 * 2 ** (([60, 64, 67, 72][(f >> 3) & 3] - 69) / 12)));
    r[0] = p & 0xFF; r[1] = p >> 8; r[7] = 0x3E; r[8] = 15 - (f & 7); r[9] = 16;
    const ep = Math.round(clock / (256 * 110)); r[11] = ep & 0xFF; r[12] = ep >> 8; r[13] = f === 0 ? 8 : 0xFF;
    extra(r, f);
    return r;
  });
  // a VGM log of the chip alone (MSX clock, no rate: 60 a second found from the writes), square C's noise struck at 0 and 16
  {
    const clock = 1789773, cmd = [], prev = new Array(14).fill(-1);
    const frames = ayFrames(clock, 32, (r, f) => { r[7] = 0x1E; r[6] = 5; r[10] = f & 15 ? Math.max(0, 15 - 2 * (f & 15)) : 15; });
    let loopAt = 0;
    frames.forEach((r, f) => {
      if (f === 0) loopAt = 0x80 + cmd.length;
      for (let k = 0; k < 14; k++) if (r[k] !== prev[k] && !(k === 13 && r[k] === 0xFF)) { cmd.push(0xA0, k, r[k]); prev[k] = r[k]; }
      cmd.push(0x62);
    });
    cmd.push(0x66);
    const V = new Uint8Array(0x80 + cmd.length), hd = new DataView(V.buffer);
    V.set(Buffer.from('Vgm '), 0); hd.setUint32(4, V.length - 4, true); hd.setUint32(8, 0x151, true); hd.setUint32(0x18, 32 * 735, true);
    hd.setUint32(0x1C, loopAt - 0x1C, true); hd.setUint32(0x20, 32 * 735, true); hd.setUint32(0x34, 0x80 - 0x34, true); hd.setUint32(0x74, clock, true);
    V.set(cmd, 0x80);
    const ab = R.readVgm(V), ax = R.readVgm(V, { exact: true });
    check(ab.channels === 4 && /60 ticks a second/.test(ab.notes[0]) && json(rowsOf(ax, 0)) === json([0, 8, 16, 24].map((r, k) => `${r}:${[60, 64, 67, 72][k]}`)),
      'AY (VGM): a log of the chip alone, its rate found from the writes, square A\'s notes every 8 frames, each struck as its volume jumps up');
    check(json(moduleNotes(ab, 3000)) === json(moduleNotes(ax, 3000)) && ab.loop === 0, 'AY (VGM): best effort plays the same notes at the same times; the log\'s loop point the loop');
    check(instOf(ax, 1) === 'Buzzer (saw)' && json(rowsOf(ax, 1)) === json([`0:${midi(clock / (256 * Math.round(clock / (256 * 110))))}`]),
      'AY (VGM): a fast repeating envelope with no tone is a buzzer, a saw at the envelope\'s pitch');
    check(/^Noise/.test(instOf(ax, 3)) && json(rowsOf(ax, 3)) === json([`0:${midi(clock / 80 / 8)}`, `16:${midi(clock / 80 / 8)}`]),
      'AY (VGM): the noise mixed into C a channel of its own, at the generator\'s rate, struck at 0 and 16');
    stable(ab, 'AY (VGM, best effort)'); stable(ax, 'AY (VGM, exact)');
    // the same beside a YM2413 (an MSX): the AY's channels first, then the FM chip's note
    const fmCmd = [0x51, 0x30, 0x10, 0x51, 0x10, 0xAC, 0x51, 0x20, 0x19], M = new Uint8Array(V.length + fmCmd.length), md = new DataView(M.buffer);
    M.set(V.subarray(0, 0x80)); M.set(fmCmd, 0x80); M.set(V.subarray(0x80), 0x80 + fmCmd.length);
    md.setUint32(4, M.length - 4, true); md.setUint32(0x10, 3579545, true); md.setUint32(0x1C, loopAt + fmCmd.length - 0x1C, true);
    const mx = R.readVgm(M, { exact: true });
    check(mx.channels === 5 && json(rowsOf(mx, 0)) === json(rowsOf(ax, 0)) && json(rowsOf(mx, 3)) === json(rowsOf(ax, 3)) && rowsOf(mx, 4).length === 1 &&
      mx.notes.some((n) => /AY-3-8910's squares/.test(n)) && mx.notes.some((n) => /YM2413/.test(n)), 'AY (VGM): beside a YM2413 (MSX) the AY keeps channels 1-4, the FM chip\'s note on 5');
  }
  // YM files: YM3! (no header), YM5! (a digidrum on C at frames 0 and 16, looping from frame 16), packed and stored in LHA archives
  const ymInterleave = (frames, regs) => Uint8Array.from({ length: frames.length * regs }, (_, i) => frames[i % frames.length][Math.floor(i / frames.length)]);
  const ym3 = new Uint8Array([...Buffer.from('YM3!'), ...ymInterleave(ayFrames(2000000, 32), 14)]);
  const drum = Uint8Array.from({ length: 800 }, (_, k) => 128 + Math.round(100 * Math.sin(k / 5) * (1 - k / 800)));
  const be = (v, n) => Array.from({ length: n }, (_, k) => (v >>> (8 * (n - 1 - k))) & 0xFF);
  const ym5Frames = ayFrames(2000000, 32, (r, f) => { if (f % 16 === 0) { r[3] |= 3 << 4; r[10] = 0; r[8] |= 1 << 5; r[15] = 77; } });
  const ym5 = new Uint8Array([...Buffer.from('YM5!LeOnArD!'), ...be(32, 4), ...be(1, 4), ...be(1, 2), ...be(2000000, 4), ...be(50, 2), ...be(16, 4), ...be(0, 2),
    ...be(drum.length, 4), ...drum, ...Buffer.from('Tune\0Someone\0Made in the test\0'), ...ymInterleave(ym5Frames, 16), ...Buffer.from('End!')]);
  const crc16 = (d) => { let c = 0; for (const x of d) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xA001 : c >>> 1; } return c; };
  const le = (v, n) => Array.from({ length: n }, (_, k) => (v >>> (8 * k)) & 0xFF);
  // -lh5-: greedy LZ77 over the 8 KB window, one block of canonical Huffman codes (the decoder's inverse)
  const lh5 = (data) => {
    const toks = [];
    for (let i = 0; i < data.length;) {
      let bl = 0, bd = 0;
      for (let j = Math.max(0, i - 8192); j < i; j++) { let l = 0; while (l < 256 && i + l < data.length && data[j + l] === data[i + l]) l++; if (l > bl) { bl = l; bd = i - j; } }
      if (bl >= 3) { toks.push([253 + bl, bd - 1]); i += bl; } else toks.push([data[i++], -1]);
    }
    const lengths = (freq) => {
      const len = new Uint8Array(freq.length);
      let heap = freq.map((f, s) => ({ f, syms: [s] })).filter((x) => x.f);
      while (heap.length > 1) { heap.sort((a, b) => a.f - b.f); const [a, b] = heap.splice(0, 2); for (const s of [...a.syms, ...b.syms]) len[s]++; heap.push({ f: a.f + b.f, syms: [...a.syms, ...b.syms] }); }
      return { len, single: heap.length === 1 && len.every((l) => !l) ? heap[0].syms[0] : -1 };
    };
    const codes = (len) => { const c = new Array(len.length), next = []; let code = 0; for (let l = 1; l <= 16; l++) { next[l] = code; code = (code + len.filter((x) => x === l).length) << 1; } len.forEach((l, s) => { if (l) c[s] = next[l]++; }); return c; };
    const out = []; let acc = 0, nb = 0;
    const put = (v, n) => { for (let k = n - 1; k >= 0; k--) { acc = acc << 1 | ((v >> k) & 1); if (++nb === 8) { out.push(acc); acc = 0; nb = 0; } } };
    const ptTree = (t, nbit, special) => {
      if (t.single >= 0) { put(0, nbit); put(t.single, nbit); return; }
      let n = t.len.length; while (n && !t.len[n - 1]) n--;
      put(n, nbit);
      for (let i = 0; i < n; i++) { const l = t.len[i]; if (l < 7) put(l, 3); else { put(7, 3); for (let k = 7; k < l; k++) put(1, 1); put(0, 1); } if (i + 1 === special) put(0, 2); }
    };
    const emit = (t, c, s) => { if (t.single < 0) put(c[s], t.len[s]); };
    const psym = (p) => (p ? 32 - Math.clz32(p) : 0);
    const cf = new Array(510).fill(0), pf = new Array(14).fill(0);
    for (const [c, p] of toks) { cf[c]++; if (p >= 0) pf[psym(p)]++; }
    if (!pf.some(Boolean)) pf[0] = 1;
    const ct = lengths(cf), pt = lengths(pf), cc = codes(ct.len), pc = codes(pt.len);
    let nC = 510; while (!ct.len[nC - 1]) nC--;
    const tsyms = Array.from(ct.len.subarray(0, nC), (l) => (l ? l + 2 : 0)), tf = new Array(19).fill(0);
    for (const s of tsyms) tf[s]++;
    const tt = lengths(tf), tc = codes(tt.len);
    put(toks.length, 16); ptTree(tt, 5, 3); put(nC, 9); for (const s of tsyms) emit(tt, tc, s); ptTree(pt, 4, -1);
    for (const [c, p] of toks) { emit(ct, cc, c); if (p >= 0) { const j = psym(p); emit(pt, pc, j); if (j > 1) put(p - (1 << (j - 1)), j - 1); } }
    put(0, 7);
    return Uint8Array.from(out);
  };
  const lzh0 = (method, packed, data, name) => {         // a level-0 header
    const h = [...Buffer.from(method), ...le(packed.length, 4), ...le(data.length, 4), 0, 0, 0, 0, 0x20, 0, name.length, ...Buffer.from(name), ...le(crc16(data), 2)];
    return Uint8Array.from([h.length, h.reduce((a, b) => a + b, 0) & 0xFF, ...h, ...packed, 0]);
  };
  const lzh2 = (data, name) => {                         // a level-2 header, stored (-lh0-), the name in an extended header
    const ext = [1, ...Buffer.from(name), 0, 0], size = 26 + ext.length;
    return Uint8Array.from([...le(size, 2), ...Buffer.from('-lh0-'), ...le(data.length, 4), ...le(data.length, 4), 0, 0, 0, 0, 0x20, 2, ...le(crc16(data), 2), 0x55, ...le(ext.length, 2), ...ext, ...data, 0]);
  };
  const packed = lh5(ym5), L5 = lzh0('-lh5-', packed, ym5, 'TUNE.YM'), L0 = lzh2(ym5, 'TUNE.YM');
  const un5 = R.lhaExtract(L5), un0 = R.lhaExtract(L0);
  check(packed.length < ym5.length && same(un5.data, ym5) && un5.name === 'TUNE.YM' && same(un0.data, ym5) && un0.name === 'TUNE.YM',
    'LHA: an lh5-packed archive (level 0) and a stored one (level 2) unpack to the file, CRC checked');
  const bad = Uint8Array.from(L5); bad[bad.length - 8] ^= 0x55;
  let threw = false; try { R.lhaExtract(bad); } catch { threw = true; }
  check(threw && R.isYm(ym3) && R.isYm(ym5) && R.isYm(L5) && R.isYm(L0) && !R.isYm(new Uint8Array(64)) && !R.isPt3(ym5), 'YM: recognised plain and in either archive; a damaged archive refused');
  const y3 = R.readYm(ym3, { exact: true }), y5 = R.readYm(ym5, { exact: true }), y5b = R.readYm(ym5), yz = R.readYm(L5, { exact: true });
  const want = [0, 8, 16, 24].map((r, k) => `${r}:${[60, 64, 67, 72][k]}`);
  check(json(rowsOf(y3, 0)) === json(want) && json(rowsOf(y5, 0)) === json(want) && y3.loop === 0 && loopRow(y5) === 16,
    'YM: YM3! and YM5! give square A\'s notes, struck as the volume jumps up; YM3! loops from the start, YM5! from its loop frame');
  check(instOf(y5, 1) === 'Buzzer (saw)' && json(rowsOf(y5, 1)) === json([`0:${midi(2000000 / (256 * 71))}`]) && y5.name === 'Tune' && y5.auth === 'Someone',
    'YM: the buzzer, the YM5! names');
  check(y5.channels === 5 && y5.waves.length === 1 && Math.abs(y5.waves[0].rate - 2457600 / 308) < 1 && json(rowsOf(y5, 4)) === json(['0:60', '16:60']) && rowsOf(y5, 2).length === 0,
    'YM: the YM5! digidrum a sample on channel 5, at its timer\'s rate, struck at 0 and 16; its channel silent meanwhile');
  check(json(moduleNotes(y5b, 3000)) === json(moduleNotes(y5, 3000)) && json(moduleNotes(yz, 3000)) === json(moduleNotes(y5, 3000)),
    'YM: best effort plays the same notes; the packed file gives the same song');
  stable(y5b, 'YM (best effort)'); stable(y5, 'YM (exact)');
  // a Pro Tracker 3.5 module: A plays four notes (sample 2, falling), B a buzzer (envelope 8 from the pattern, sample 4), C a noise drum (sample 3)
  const m = new Uint8Array(1024), put16 = (o, v) => { m[o] = v & 0xFF; m[o + 1] = v >> 8; };
  m.set(Buffer.from('ProTracker 3.5 compilation of Test tune'.padEnd(62, ' ') + ' by ' + 'Someone'.padEnd(32, ' ') + ' '), 0);
  m[99] = 0; m[100] = 3; m[101] = 2; m[102] = 1;
  m.set([0, 3, 0xFF], 201);
  let at = 256;
  const block = (bytes) => { const o = at; m.set(bytes, o); at += bytes.length; return o; };
  put16(169, block([0, 1, 0]));                                                    // ornament 0: none
  const line = (b0, b1, tone = 0) => [b0, b1, tone & 0xFF, (tone >> 8) & 0xFF];
  put16(105 + 2, block([0, 1, ...line(1, 0x8F)]));                                // sample 1: square, full
  put16(105 + 4, block([3, 4, ...line(1, 0x8F), ...line(1, 0x8C), ...line(1, 0x89), ...line(1, 0x86)]));   // sample 2: falling
  put16(105 + 6, block([3, 4, ...line(11, 0x1F), ...line(11, 0x1A), ...line(11, 0x15), ...line(11, 0x10)]));  // sample 3: noise 5, tone off
  put16(105 + 8, block([0, 1, ...line(0, 0x9F)]));                                // sample 4: the envelope, tone and noise off
  const ep = Math.round(1773400 / (256 * 55));
  const pats = [[0xD2, 0xB1, 2, 0x50 + 48, 0x50 + 52, 0x50 + 55, 0x50 + 60, 0], [0xB1, 8, 0x18, ep >> 8, ep & 0xFF, 8, 0x50 + 24], [0xD3, 0xB1, 4, 0x50 + 36, 0x50 + 36],
    [0xD2, 0xB1, 2, 0x50 + 60, 0x50 + 55, 0x50 + 52, 0x50 + 48, 0], [0xB1, 8, 0xC0], [0xB1, 8, 0xD0]].map(block);
  m[103] = at & 0xFF; m[104] = at >> 8; pats.forEach((p) => { put16(at, p); at += 2; });
  const P = m.subarray(0, at);
  const pb = R.readPt3(P), px = R.readPt3(P, { exact: true });
  const pt = (n) => midi(1773400 / (16 * n));                                    // version 3.5, table 0: C-5 0xC2, E-5 0x9A, G-5 0x82, C-6 0x61
  check(R.isPt3(P) && pb.name === 'Test tune' && pb.auth === 'Someone' && json(rowsOf(px, 0)) ===
    json([0, 6, 12, 18, 24, 30, 36, 42].map((r, k) => `${r}:${pt([0xC2, 0x9A, 0x82, 0x61, 0x61, 0x82, 0x9A, 0xC2][k])}`)),
  'PT3: the module played: A\'s notes from the pattern, two rows each at speed 3, up then down in the next position');
  check(loopRow(px) === 24 && px.order.reduce((n, k) => n + px.patterns[k].rows, 0) === 48, 'PT3: it loops to its loop position (the second, from frame 24)');
  check(instOf(px, 1) === 'Buzzer (saw)' && json(rowsOf(px, 1)) === json([`0:${midi(1773400 / (256 * ep))}`]), 'PT3: the pattern\'s envelope with no tone or noise a buzzer, until the pause');
  check(json(rowsOf(px, 3)) === json([`0:${midi(1773400 / 80 / 8)}`, `12:${midi(1773400 / 80 / 8)}`]) && rowsOf(px, 2).length === 0,
    'PT3: the noise drum on the noise channel at the sample\'s noise period, struck by each note; its square silent');
  check(json(moduleNotes(pb, 3000)) === json(moduleNotes(px, 3000)), 'PT3: best effort plays the same notes at the same times');
  stable(pb, 'PT3 (best effort)'); stable(px, 'PT3 (exact)');
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.ay-'));
  try {
    const { execFileSync } = await import('child_process');
    for (const [name, bytes, song] of [['t.ym', L5, R.readYm(L5)], ['t.pt3', P, pb]]) {
      fs.writeFileSync(path.join(tmp, name), bytes);
      execFileSync(process.execPath, [path.join(WEB, 'converters', 'ym2rsng.js'), path.join(tmp, name), '-o', path.join(tmp, 'out.rsng')], { stdio: 'pipe' });
      const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 'out.rsng'))).buffer);
      check(json(moduleNotes(cli, 3000)) === json(moduleNotes(song, 3000)), `ym2rsng.js: the same song from the command line (${name})`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// 17. the SPC700, BRR samples and an .spc, made here
{
  const { Spc700 } = R;
  // run `code` at $0200 until it stops (a STOP at its end); setup(cpu) first
  const exec = (code, setup) => {
    const c = new Spc700(); c.control = 0; c.pc = 0x200; c.ram.set([...code, 0xFF], 0x200);
    if (setup) setup(c);
    for (let n = 0; n < 100000 && c.stopped < 0; n++) c.step();
    return c;
  };
  let c = exec([0xE8, 0x7F, 0x88, 0x01]);              // MOV A,#$7F; ADC A,#1
  check(c.a === 0x80 && (c.psw & 0xCB) === 0xC8 && c.cyc === 7, 'SPC700: ADC overflows into N, V and H, not C; 2 + 2 + 3 cycles');
  c = exec([0x80, 0xE8, 0x10, 0xA8, 0x20]);            // SETC; MOV A,#$10; SBC A,#$20
  check(c.a === 0xF0 && !(c.psw & 1) && c.psw & 0x80, 'SPC700: SBC borrows (C clear)');
  c = exec([0xE8, 0x19, 0x60, 0x88, 0x28, 0xDF]);      // 19 + 28, DAA
  check(c.a === 0x47, 'SPC700: DAA after a half carry');
  c = exec([0x8D, 0x12, 0xE8, 0x34, 0xCF]);            // MUL YA
  check(c.y === 0x03 && c.a === 0xA8 && c.cyc === 2 + 2 + 9 + 3, 'SPC700: MUL YA in 9 cycles');
  c = exec([0x8D, 0x01, 0xE8, 0x00, 0xCD, 0x07, 0x9E]); // 256 / 7
  check(c.a === 36 && c.y === 4 && !(c.psw & 0x40), 'SPC700: DIV YA,X');
  c = exec([0x8F, 0x34, 0x10, 0x8F, 0x12, 0x11, 0x8D, 0xFF, 0xE8, 0xFF, 0x7A, 0x10]);   // $FFFF + $1234
  const add = [c.y << 8 | c.a, c.psw & 1];
  c = exec([0x8F, 0x34, 0x10, 0x8F, 0x12, 0x11, 0x8D, 0x12, 0xE8, 0x33, 0x9A, 0x10]);   // $1233 - $1234
  check(json(add) === json([0x1233, 1]) && (c.y << 8 | c.a) === 0xFFFF && !(c.psw & 1) && c.psw & 0x80, 'SPC700: ADDW carries, SUBW borrows');
  check(exec([0xE8, 0x00, 0xF0, 0x00]).cyc === 9 && exec([0xE8, 0x00, 0xD0, 0x00]).cyc === 7, 'SPC700: a branch taken costs 2 more cycles');
  c = exec([0x62, 0x20, 0x63, 0x20, 0x02, 0xE8, 0x01, 0xE8, 0x02, 0x72, 0x20, 0x3F, 0x20, 0x03, 0x2D, 0xE8, 0x00, 0xAE],
    (k) => k.ram.set([0xE8, 0x55, 0x6F], 0x320));      // SET1, BBS over a MOV, CLR1, CALL, PUSH/POP
  check(c.a === 0x55 && c.ram[0x20] === 0 && c.sp === 0xEF, 'SPC700: SET1, BBS, CLR1, CALL and RET, PUSH and POP');
  c = exec([0xE8, 0x0F, 0x0E, 0x00, 0x03, 0xAA, 0x00, 0x63, 0xEA, 0x00, 0x63], (k) => { k.ram[0x300] = 0xF0; });   // TSET1, MOV1, NOT1
  check(c.ram[0x300] === 0xF7 && c.psw & 1 && !(c.psw & 2), 'SPC700: TSET1, MOV1 C,m.b and NOT1 m.b');
  // T0 at 8 kHz, target 4: enabled at cycle 5, read at cycle 610 (4 steps of 128 cycles): out 1, and 0 when read again
  c = exec([0x8F, 0x04, 0xFA, 0x8F, 0x01, 0xF1, 0xCD, 100, 0x1D, 0xD0, 0xFD, 0xE4, 0xFD, 0xF8, 0xFD]);
  check(c.a === 1 && c.x === 0, 'SPC700: timer 0 counts to its target at 8 kHz; reading its counter clears it');
  const dw = [];
  c = exec([0xE4, 0xF5, 0x8F, 0x4C, 0xF2, 0x8F, 0x03, 0xF3, 0xEB, 0xF3], (k) => { k.ports[1] = 0x77; k.onDsp = (r, v) => dw.push([r, v]); });
  check(c.a === 0x77 && json(dw) === json([[0x4C, 3]]) && c.y === 3 && c.dsp[0x4C] === 3, 'SPC700: a port reads the main CPU\'s value; DSP writes through $F2/$F3');
  check(new Spc700().rd(0xFFFE) === 0xC0, 'SPC700: the stand-in IPL ROM is mapped with CONTROL bit 7');

  // BRR: block A (filter 0, all 1s at shift 12), block B (filter 1, zeros: falls by 15/16 a sample, end + loop) looping to B
  const ram = new Uint8Array(0x10000);
  ram.set([0xC0, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0xC7, 0, 0, 0, 0, 0, 0, 0, 0], 0x1000);
  const brr = R.spcBrr(ram, 0x1000, 0x1009);
  const fall = (p) => (p >> 1) + ((-p) >> 5) << 1;    // filter 1 with a zero nibble
  let e = 4096; const first = []; for (let i = 0; i < 16; i++) first.push(e = fall(e));
  let g = first[15], steady = []; for (let pass = 0; pass < 5; pass++) { steady = []; for (let i = 0; i < 16; i++) steady.push(g = fall(g)); }
  check(brr.pcm.length === 32 && brr.loopStart === 16 && brr.loopLength === 16 && brr.pcm.slice(0, 16).every((x) => x === 4096) &&
    brr.pcm[16] < first[15] && brr.pcm[16] > 0, 'BRR: shift and filter 0; a loop decoded with the history it has when it loops');
  check(first[0] === 3840 && first[1] === 3600, 'BRR: filter 1 falls by 15/16 a sample');
  ram.set([0xC1, 0x7F, 0x80, 0, 0, 0, 0, 0, 0], 0x2000);
  const one = R.spcBrr(ram, 0x2000, 0x2000);
  check(one.loopLength === 0 && one.pcm.length === 16 && one.pcm[0] === 28672 && one.pcm[1] === -4096 && one.pcm[2] === -32768,
    'BRR: a one-shot (end without loop); nibbles 7, -1 and -8');

  // an .spc: the driver keys on voice 1 (sample 1, an octave down, left) and voice 0 (sample 0) every 8 ticks of timer 0, by turns
  const w = (r, v) => [0x8F, r, 0xF2, 0x8F, v, 0xF3];
  const setup = [...w(0x5D, 0x03), ...w(0x0C, 0x7F), ...w(0x1C, 0x7F),
    ...w(0x00, 0x7F), ...w(0x01, 0x7F), ...w(0x02, 0x00), ...w(0x03, 0x10), ...w(0x04, 0), ...w(0x05, 0xFF), ...w(0x06, 0xE0),
    ...w(0x10, 0x7F), ...w(0x11, 0x00), ...w(0x12, 0x00), ...w(0x13, 0x08), ...w(0x14, 1), ...w(0x15, 0xFF), ...w(0x16, 0xE0),
    ...w(0x5C, 0)];
  const prog = [...setup, 0x8F, 0x80, 0xFA, 0x8F, 0x00, 0x04, 0x8F, 0x01, 0xF1,
    0xE4, 0xFD, 0xF0, 0xFC, 0xAB, 0x04, 0xE4, 0x04, 0x28, 0x07, 0xD0, 0xF4,
    0xE4, 0x04, 0x5C, 0x5C, 0x5C, 0x28, 0x01, 0xBC, 0x8F, 0x4C, 0xF2, 0xC4, 0xF3, 0x2F, 0xE5];
  const spc = (code = prog) => {
    const f = new Uint8Array(0x10200);
    f.set(Buffer.from('SNES-SPC700 Sound File Data v0.30'), 0); f.set([26, 26, 26, 30], 0x21);
    f.set([0x00, 0x02, 0, 0, 0, 0, 0xEF], 0x25);
    f.set(Buffer.from('Test SPC'), 0x2E); f.set(Buffer.from('Test game'), 0x4E); f.set(Buffer.from('Dumper'), 0x6E);
    f.set(Buffer.from('120'), 0xA9); f.set(Buffer.from('5000'), 0xAC); f.set(Buffer.from('Tester'), 0xB1);
    f.set(code, 0x100 + 0x200);
    f.set([0x00, 0x04, 0x00, 0x04, 0x00, 0x05, 0x00, 0x05], 0x100 + 0x300);
    f.set([0xC3, 0x77, 0x77, 0x77, 0x77, 0x99, 0x99, 0x99, 0x99], 0x100 + 0x400);
    f.set([0xC0, 0x12, 0x34, 0x56, 0x70, 0xFE, 0xDC, 0xBA, 0x98, 0xC1, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x00], 0x100 + 0x500);
    return f.buffer;
  };
  const S = spc(), head = R.readSpcFile(S);
  check(R.isSpc(new Uint8Array(S)) && head.title === 'Test SPC' && head.game === 'Test game' && head.artist === 'Tester' &&
    head.seconds === 120 && head.fadeMs === 5000 && head.pc === 0x200, 'SPC: the header and ID666 tags (text form) read');
  const sb = R.readSpc(S, { maxSeconds: 30 }), sx = R.readSpc(S, { maxSeconds: 30, exact: true });
  const notesOf = (s, ch) => s.order.flatMap((k) => s.patterns[k].cells[ch]).map((cl, r) => (cl && cl.note !== null ? [r, cl.note] : null)).filter(Boolean);
  const s6 = R.readSpc(S, { seconds: 6, exact: true }), n0 = notesOf(s6, 0), n1 = notesOf(s6, 1);
  check(s6.channels === 8 && n0.length > 4 && n0.every(([, n]) => n === 60) && n1.every(([, n]) => n === 48) &&
    n0.slice(1).every(([r], k) => r - n0[k][0] === 16) && n1.slice(1).every(([r], k) => r - n1[k][0] === 16) && n0[0][0] - n1[0][0] === 8,
    'SPC: exact import: voice 0 at its sample\'s pitch, voice 1 an octave lower, each every 16 ticks, 8 apart');
  check(sb.loop >= 0 && json(moduleNotes(sb, 3000)) === json(moduleNotes(sx, 3000)) && sb.ticksPerRow === 8,
    'SPC: best effort: a row every 8 ticks, the same notes at the same times, the loop found');
  // a driver with a 16-bit tempo accumulator (timer 0 at 500 Hz, $2901 added each period, a music tick on each carry, a note
  // every 8): its notes fall a tick early or late from a grid of about 12.5 ticks, and repeat to the tick only after 131 s
  const accDriver = [...setup, 0x8F, 0x10, 0xFA, 0x8F, 0x00, 0x04, 0x8F, 0x00, 0x05, 0x8F, 0x00, 0x06, 0x8F, 0x01, 0x07, 0x8F, 0x29, 0x08, 0x8F, 0x01, 0xF1,
    0xE4, 0xFD, 0xF0, 0xFC, 0xBA, 0x05, 0x7A, 0x07, 0xDA, 0x05, 0x90, 0xF4, 0xAB, 0x04, 0xE4, 0x04, 0x28, 0x07, 0xD0, 0xEC,
    0xE4, 0x04, 0x5C, 0x5C, 0x5C, 0x5C, 0x28, 0x01, 0xBC, 0x8F, 0x4C, 0xF2, 0xC4, 0xF3, 0x2F, 0xDC];
  const acc = R.readSpc(spc(accDriver), { maxSeconds: 30 }), accb = R.readSpc(spc(accDriver), { seconds: 4 }), accx = R.readSpc(spc(accDriver), { seconds: 4, exact: true });
  const parse = (ch) => ch.map((x) => x.split(':').map(Number)).sort((p, q) => p[0] - q[0]);
  const near = (a, b) => a.every((ch, i) => { const x = parse(ch), y = parse(b[i]); return x.every((e, k) => y[k] && Math.abs(e[0] - y[k][0]) <= 20 && e[1] === y[k][1]); });
  check(acc.loop >= 0 && acc.notes.some((x) => /its notes do/.test(x)) && near(moduleNotes(acc, 3000), moduleNotes(accx, 3100)),
    'SPC: a tempo accumulator: the loop of its notes found, though its registers never repeat');
  check([acc, accb].every((s) => s.ticksPerRow === 12 && s.notes.some((x) => /grid of 99\.\d ms/.test(x)) && s.notes.some((x) => /\(100% of the notes on the grid\)/.test(x))) &&
    moduleNotes(accb, 3000)[0].length >= 14 && near(moduleNotes(accb, 3000), moduleNotes(accx, 3100)) && near(moduleNotes(accx, 2900), moduleNotes(accb, 3000)),
    'SPC: a tempo accumulator: best effort lays its notes on their own grid of 12.5 ticks, each within 20 ms of where it was');
  const ins = (s, ch) => { const cl = notesOf(s, ch)[0]; return s.order.flatMap((k) => s.patterns[k].cells[ch])[cl[0]].inst; };
  const w0 = R.getU32(sx.instruments[ins(sx, 0)].bytes, 76), w1 = R.getU32(sx.instruments[ins(sx, 1)].bytes, 76);
  check(sx.waves.length === 2 && w0 !== w1 && sx.waves[w0].loopLength === 16 && sx.waves[w0].loopStart === 0 && sx.waves[w0].rate === 32000 &&
    sx.waves[w1].loopLength === 0 && sx.waves[w1].frames === 32 && sx.waves[w1].format === 0, 'SPC: two BRR samples, one looping, as 16-bit samples');
  const pos = sx.order.flatMap((k) => sx.patterns[k].cells[1]).flatMap((cl) => (cl ? cl.raw : [])).find((x) => x[0] === R.CH.POSITION);
  const ib = sx.instruments[ins(sx, 0)].bytes;
  check(pos && pos[1] === 0x81 && ib[74] === 255 && ib[72] === 0, 'SPC: voice 1 hard left; ADSR $FF $E0 as an instant attack, full sustain');
  check(/^The song is rebuilt/.test(sb.lost[0]) && sb.lost.length === 1 && sb.name === 'Test SPC' && sb.auth === 'Tester', 'SPC: always told it is rebuilt; named from its tags');
  for (const [sg, what] of [[sb, 'best effort'], [sx, 'exact']]) {
    const out = R.writeSong(sg);
    check(same(R.writeSong(R.readSong(out.buffer)), out), `SPC (${what}): written and read back stably`);
  }
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.spc-'));
  try {
    fs.writeFileSync(path.join(tmp, 't.spc'), new Uint8Array(S));
    const { execFileSync } = await import('child_process');
    execFileSync(process.execPath, [path.join(WEB, 'converters', 'spc2rsng.js'), path.join(tmp, 't.spc'), '-o', path.join(tmp, 't.rsng'), '--seconds', '6'], { stdio: 'pipe' });
    const cli = R.readSong(new Uint8Array(fs.readFileSync(path.join(tmp, 't.rsng'))).buffer), fixed = R.readSpc(S, { seconds: 6 });
    check(json(moduleNotes(cli, 3000)) === json(moduleNotes(fixed, 3000)) && cli.name === 'Test SPC', 'spc2rsng.js: the same song from the command line');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
console.log(`${checks - failed}/${checks} checks passed`);
process.exit(failed ? 1 : 0);
