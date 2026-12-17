// SPDX-License-Identifier: GPL-3.0-only
// Minoarc songs: the library of Voices and the converters (page/index.html): the chunk container
// (the Minoarc chunk container), and a tracker song (patterns, an order list,
// instruments) compiled to and read back from a .rsng (the Minoarc song format,
// the song section of Minoarc's console_sys.h).
//
// A tracker song is written in a fixed shape: every pattern of every
// channel is one phrase (rows of commands and waits, then CH_RETURN), and
// each channel's stream calls those phrases in the order list's order. The
// private chunk xTRK keeps what the song data cannot: rows per pattern, the
// order list, the names. With it, reading a song back is exact. A song
// without it (made by a converter) is read best effort: its notes laid on a
// row grid, and every command that has no column kept in the cell as it is.
//
// The modules of src/ as one object: `import RSNG from` this file (Node),
// or the pages' inlined copy (scripts/build.mjs), which sets globalThis.RSNG.

import { crc32 } from '../lib/chunks.mjs';
import { adler32, deflate, gunzip, inflateRaw, isGzip, zlibDeflate } from '../lib/deflate.mjs';
import { decodePng, encodePng, isPng } from '../lib/png.mjs';
import { base64ToBytes, bytesToBase64 } from '../lib/base64.mjs';
import { KINDS, appUrl, fileAddress, kindOfFileName, readAddress } from '../lib/kinds.mjs';
import { escapeHtml, formatAgo, formatDate, formatSize, plural } from '../lib/text.mjs';
import { CH, COMMAND_NAMES, FILTERS, FX_LETTERS, INSTRUMENT_SIZE, INST_FIELDS, NO_LOOP, OP_FIELDS, WAVES, defaultInstruments, envMs, getField, hex2, makeInstrument, msEnv, noteName, rawName, readContainer, setField, writeContainer } from './format.js';
import { NO_WAVE, OP_TABLE_SMOOTH, SAMPLE_FORMATS, TABLE_SHAPES, WAVE_SAMPLE, WAVE_TABLE, getU32, newSample, newTable, quantizeTable, sampleFrame, setTableLength, setU32, shapeTable, waveUsers } from './waves.js';
import { EXTRA, PATCH_FIELDS, SWEEP_MODES, cellEmpty, compileSong, decodeExtra, defaultExtra, emptyCell, encodeExtra, flattenChannel, newPattern, newSong, playOrder, readSong, setChannels, setRows, tickMs, writeSong } from './song.js';
import { chase, entryBytes, writePlay } from './chase.js';
import { isMod } from './mod.js';
import { isIt, isS3m, isXm, readMod, readTracked } from './tracked.js';
import { BANK_NOTICE, gmBank } from './wopl.js';
import { isMidi, keepUsedInstruments, midiChannels, readMidi } from './midi.js';
import { C64, Cpu6510 } from './c64.js';
import { isSid, readSid, readSidFile, runSid } from './sid.js';
import { FM_CHIPS } from './fm.js';
import { Sm83 } from './sm83.js';
import { GbApu, isGbs, readGbs, readGbsFile, runGbs } from './gb.js';
import { isLha, lhaExtract } from './lha.js';
import { aySong, isPt3, isYm, readPt3, readPt3File, readYm, readYmFile, runPt3 } from './ay.js';
import { isVgm, readVgm, readVgmFile, runVgm } from './vgm.js';
import { NesApu, NesCpu, isNsf, isNsfe, readNsf, readNsfFile, runNsf } from './nes.js';
import { Spc700 } from './spc700.js';
import { isSpc, readSpc, readSpcFile, runSpc, spcBrr } from './snes.js';
import { SOUND_MAX_SECONDS, SOUND_RATE, fft, hzNote, measurePlay, noteStarts, palettePng, pitchAt, renderPlay, soloSong, soundEngine, spectrogramPng, wavBytes } from './sound.js';
import { checkInput, makeToolApi, plainJson, schema, toolInfo } from '../lib/tools.mjs';
import { API_TOOLS, API_VERSION, apiSession, buildApi, cellToJson, extraToJson, deepCopy, fileKind, fileSongs, fromBase64, giveWave, readAnySong, remember, setOperatorField, toBase64, undoStep } from './api.js';
import { mcpContent, registerWebMcp } from '../lib/webmcp.mjs';

const RSNG = {
  CH, COMMAND_NAMES, crc32, readContainer, writeContainer, readSong, readMod, isMod, readTracked, isS3m, isXm, isIt, readMidi, isMidi, readSid, isSid, readSidFile, runSid, C64, Cpu6510, readVgm, isVgm, readVgmFile, runVgm, FM_CHIPS, gunzip, inflateRaw, isGzip, readNsf, isNsf, isNsfe, readNsfFile, runNsf, NesApu, NesCpu, midiChannels, gmBank, keepUsedInstruments, BANK_NOTICE, writeSong, writePlay, playOrder, compileSong, tickMs, chase, entryBytes, newSong, newPattern, emptyCell, cellEmpty, setChannels, setRows, defaultInstruments, makeInstrument, OP_FIELDS, INST_FIELDS, WAVES, WAVE_SAMPLE, WAVE_TABLE, OP_TABLE_SMOOTH, NO_WAVE, SAMPLE_FORMATS, TABLE_SHAPES, newTable, newSample, shapeTable, quantizeTable, setTableLength, sampleFrame, waveUsers, getU32, setU32, FILTERS, getField, setField, envMs, msEnv, noteName, hex2, rawName, FX_LETTERS, flattenChannel, NO_LOOP, INSTRUMENT_SIZE, EXTRA, SWEEP_MODES, PATCH_FIELDS, decodeExtra, encodeExtra, defaultExtra,
  readGbs, isGbs, readGbsFile, runGbs, GbApu, Sm83,
  isLha, lhaExtract, aySong, isYm, readYm, readYmFile, isPt3, readPt3, readPt3File, runPt3,
  readSpc, isSpc, readSpcFile, runSpc, Spc700, spcBrr,
  makeToolApi, plainJson, schema, toolInfo,
  API_TOOLS, API_VERSION, apiSession, buildApi, cellToJson, checkInput, extraToJson, deepCopy, fileKind, fileSongs, fromBase64, giveWave, readAnySong, remember, setOperatorField, toBase64, undoStep,
  mcpContent, registerWebMcp,
  adler32, deflate, zlibDeflate, decodePng, encodePng, isPng, base64ToBytes, bytesToBase64,
  KINDS, appUrl, fileAddress, kindOfFileName, readAddress,
  escapeHtml, formatAgo, formatDate, formatSize, plural,
  SOUND_MAX_SECONDS, SOUND_RATE, fft, hzNote, measurePlay, noteStarts, palettePng, pitchAt, renderPlay, soloSong, soundEngine, spectrogramPng, wavBytes,
};
export default RSNG;
