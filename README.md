# Minoarc Voices

A pattern tracker for Minoarc songs (`.rsng`) that runs in the browser: write,
open, play and save songs, and open MIDI files, tracker modules (MOD, S3M,
XM, IT), C64 SID tunes, Mega Drive / Genesis VGM logs, NES tunes (NSF), Game Boy music (GBS), AY-3-8910 / YM2149 music (YM files, Pro Tracker 3 modules) and SNES music (SPC), converted on opening. Files are read in the browser and never
uploaded.

**Live:** https://minoarc.com/voices/

The page runs the Minoarc console's own audio engine (its built-in audio
driver, synth and song player, and its stereo mixer) as WebAssembly
(`engine/player.wasm`), so songs sound as they do on the console. Served over
http the engine runs in an `AudioWorklet` (`page/player-worklet.js`); opened from
disk, where browsers refuse worklet modules, the same code runs on the page
through a `ScriptProcessorNode`.

## The project

A Node project with no dependencies (Node 24.22.1 or later):

| Path | What it is |
| --- | --- |
| `page/` | the page (`index.html`) and its audio thread (`player-worklet.js`) |
| `lib/` | from minoarc/library: the classic scripts the build inlines, the store (`minoarc-store.js`), the project picker (`minoarc-picker.js`) and saving, opening and dropped files (`minoarc-files.js`), and `chunks.mjs`, the Minoarc chunk container and CRC-32, `deflate.mjs`, deflate with zlib and gzip, `png.mjs`, PNG reading and writing, `webmcp.mjs`, the WebMCP registration and `mcpContent`, and `base64.mjs`, bytes to base64 and back, `kinds.mjs`, the file kinds and the page's address (`?project=…&song=…`), `text.mjs`, HTML escaping and other text helpers, `tools.mjs`, the tool table core (input checks and the call wrapper `src/api.js` builds on), `mcp.mjs`, the MCP protocol handler and stdio transport `mcp/server.js` runs, `root-files.mjs`, the root folder its files are kept in, `build-tools.mjs` and `serve.mjs`, the build steps and local web server the scripts run (these three Node only), and `minoarc-theme.css`, the shared look that the build inlines before the page's own CSS; each a byte-for-byte copy listed in `scripts/sync-library.mjs` (`npm run sync-library` refreshes them) that `test/library.test.mjs` checks against `../library/src` when that folder is there; never edit it here |
| `src/` | the song library, ES modules: the song commands and the container calls (`format.js`, over `lib/chunks.mjs`), samples and wavetables (`waves.js`), tracker songs, compiling and reading back (`song.js`), the start state of a position (`chase.js`), ProTracker modules (`mod.js`), Scream Tracker 3, FastTracker 2 and Impulse Tracker modules (`tracked.js`), the General MIDI bank (`wopl.js`), MIDI files (`midi.js`), the emulated 6510 and C64 (`c64.js`), SID tunes (`sid.js`), gzip for `.vgz` (`lib/deflate.mjs`), VGM logs (`vgm.js`) and their other FM chips (`fm.js`), NES tunes and the NES APU (`nes.js`), the emulated SM83 (`sm83.js`), Game Boy GBS files and sound (`gb.js`), LHA archives (`lha.js`), the AY-3-8910 / YM2149 with YM files and PT3 modules (`ay.js`), the emulated SPC700 (`spc700.js`), SNES SPC snapshots (`snes.js`); the sound rendered by the engine without speakers, measured, drawn as a spectrogram and written as WAV (`sound.js`), its PNG written by `lib/png.mjs`; the API, one table of tools that open, read, edit, undo and save a song (`api.js`), and its WebMCP registration (`lib/webmcp.mjs`); `index.js` gathers them as one object |
| `converters/` | `midi2rsng.js`, `mod2rsng.js`, `sid2rsng.js`, `vgm2rsng.js`, `nsf2rsng.js`, `gbs2rsng.js`, `ym2rsng.js` and `spc2rsng.js`: MIDI files, modules (MOD, S3M, XM, IT), SID tunes, VGM logs, NES tunes, GBS files, YM files, PT3 modules and SPC snapshots to `.rsng` from the command line, on the same library |
| `mcp/server.js` | the API as a local MCP server (stdio), for Claude Code and other MCP clients |
| `engine/player.wasm` | the audio engine, prebuilt (see [Licences](#licences)) |
| `banks/dmxopl3/` | the General MIDI instruments (DMXOPL3, MIT) |
| `scripts/build.mjs` | builds `dist/index.html`: the page with the engine, the worklet, the library (its modules joined into one script) and the bank inlined |
| `scripts/serve.mjs` | serves `dist/` on `127.0.0.1` to try the page over http |
| `test/` | the tests, with the Martin Galway songs they read (`test/fixtures/martin-galway/`) |
| `.github/workflows/pages.yml` | tests every push and pull request; on `main`, builds the page and publishes it to GitHub Pages |

```sh
npm test                                     # the tests
npm run build                                # dist/index.html, which opens straight from disk
npm run serve                                # http://127.0.0.1:8000/
npm run mcp -- ~/songs                       # the MCP server, working on the songs in ~/songs
npm run midi2rsng -- tune.mid -o tune.rsng   # a MIDI file to a song
npm run mod2rsng -- tune.it -o tune.rsng     # a module (MOD, S3M, XM, IT) to a song; --exact plays it tick by tick
npm run sid2rsng -- tune.sid -o tune.rsng    # a SID tune to a song; --song N for a subtune, --seconds S for a fixed length
npm run vgm2rsng -- tune.vgz -o tune.rsng    # a VGM log (.vgm, .vgz) to a song; --seconds S for a fixed length
npm run nsf2rsng -- tune.nsf -o tune.rsng    # an NES tune (.nsf, .nsfe) to a song; --song N, --seconds S, --exact as for SID
npm run gbs2rsng -- music.gbs -o music.rsng  # Game Boy music to a song; --song N, --seconds S, --exact as for SID tunes
npm run ym2rsng -- tune.ym -o tune.rsng      # a YM file or a PT3 module (.pt3) to a song; --seconds S for a fixed length
npm run spc2rsng -- tune.spc -o tune.rsng    # SNES music (.spc) to a song; --seconds S for a fixed length
```

The library's modules keep to a form `scripts/build.mjs` joins without a bundler:
one-line `import { ... } from './x.js'`, `export` only in front of
top-level declarations, and top-level names unique across `src/`.

## Voices

- **Songs are ordinary `.rsng` files.** A tracker song is written in a fixed
  shape: each pattern of each channel is one phrase (rows of commands and
  waits, then `CH_RETURN`), and each channel's stream calls them in the order
  list's order, with `CH_LOOP` / `CH_LOOP_END` around the part that loops.
  Every player plays it like any other song.
- **`xTRK`** is Voices' private chunk (in the Minoarc chunk container, tags
  starting with `x` are private, and readers skip them). It holds what the
  song data cannot: ticks per row, rows per beat, each pattern's rows and
  name, the order list, the loop position and the instruments' names, as
  JSON. With it, opening a song is exact.
- **Songs without `xTRK`** (made by the converters) open best effort: their
  commands laid on the largest row grid nearly every note falls on (with
  64 notes or more, any grid up to 64 ticks, such as a driver's 7 frames), in
  patterns of 64 rows, equal patterns shared. A command between rows moves
  to the nearest one. **Exact import** lays them on one tick a row instead,
  so they sound exactly as before, in long patterns.
- **ProTracker modules** (`.mod`, 1 to 99 channels) open too, converted
  on opening. Best effort keeps the module's patterns, order and loop
  (`Bxx`), its effects on the effect column where there is one or as extra
  commands (`8xx`, `9xx`), and lists the ones it cannot carry over. Exact
  import plays it as ProTracker does, tick by tick, on one tick a row.
  `converters/mod2rsng.js` converts modules with the same
  code. Each sample is an instrument playing it on Op 4, without
  smoothing as on the Amiga. A converted song is saved as a new `.rsng`.
- **Scream Tracker 3** (`.s3m`) and **FastTracker 2** (`.xm`) modules open
  the same way (`src/tracked.js`), S3M's effects read as their XM equals.
  Each sample is an instrument (an XM instrument with several samples,
  one each, the key map picking the right one per note); 8- and 16-bit
  samples, XM's ping-pong loops unrolled forward. Best effort keeps the
  patterns and order, fits an XM instrument's volume envelope to the
  operator's attack, decay, sustain and release, and lists what it cannot
  carry over; exact import plays the module tick by tick, envelopes,
  fade-out, linear or Amiga pitch, global volume and panning included.
- **More than 16 channels** (common in XM and IT, and in MOD's `xxCH`): the song player has
  16, but a module rarely plays on all of its channels at once. Chords,
  doubled notes and echoes (the same note a few rows later on the next
  channel, quieter) each take a channel that is idle most of the time.
  So each pattern is cut into notes, from a note to the next note, note
  off or volume 0 on its channel, or to the end of a sample that does not
  loop, and the notes are packed onto 16 channels where they do not
  overlap, each with its own channel's pan and volume. Where more than 16
  sound at once, a note that has sounded a while gives way to a new one,
  and echoes, doubled notes and the inner voices of chords go before an
  instrument's leading note. Speed, tempo, breaks and jumps are kept.
  A packed song is always flagged as rearranged: its notes sit on other
  channels than in the module, so its patterns are not the original's.
- **Not as in the original:** when an import rearranges the music (a
  module packed onto 16 channels, any SID tune, VGM log or SPC) or cannot keep all of it (module
  notes where more than 16 sound at once, MIDI notes beyond 16 channels,
  drums the kit has no sound for), Voices says so in a notice on opening, and the converters
  print a warning for each.
- **Impulse Tracker** (`.it`) modules open the same way, in sample or
  instrument mode, with IT 2.14 and 2.15 compressed samples unpacked on
  opening, linear or Amiga pitch, volume and panning envelopes, sample and
  channel volumes. Not carried over, and listed: new note actions (a note
  cuts the one before), pitch and filter envelopes, sustain loops (held at
  their start), surround, panbrello and MIDI macros.
- **MIDI files** (`.mid`, type 0 and 1) open too. The instruments are
  always the 128 General MIDI programs (00-7F, by name) and then the drum
  kit, from DMXOPL3, an OPL3 bank (`banks/dmxopl3/`, MIT licence),
  which the page carries and `gmBank` turns into this synth's instruments.
  A part plays its program (a program 0 gives way to a track name that
  says "bass", "pad", ...), with its volume and expression, on as many
  channels as it has notes at once; then the notes are laid on rows like
  any song without tracker data. `converters/midi2rsng.js`
  converts MIDI files with the same code.
- **C64 SID tunes** (`.sid`, PSID and RSID) open too. A SID tune is a
  program, so it is never read as music: it runs on an emulated C64
  (`src/c64.js`: the 6510 with its undocumented opcodes, CIA timers, the
  raster interrupt, NMI and a stand-in KERNAL of a few bytes), and only
  what it writes to the SID chip counts, whoever wrote its player. The SID
  itself is not emulated; its registers are read each tick (a frame, or a
  CIA timer period), and `src/sid.js` turns them into a song: each voice a
  channel, a note at the nearest pitch where a voice is struck, bends for
  what the pitch does after, each sound (waveform, envelope, filter) an
  instrument, and pulse width, waveform and filter changes during a note as
  patches of it. Samples played through the volume register (digi drums)
  are rendered to 8-bit PCM, equal ones shared, on a channel of their own.
  The tune runs until it repeats itself (the song's loop) or falls silent,
  for up to ten minutes; a short repeat that starts late is its end state
  and ends the song. Its own patterns cannot be read, so they are worked
  out from the sound, and the notice says so. Not carried over: ring
  modulation and hard sync between voices, and combined waveforms (played
  as one). `converters/sid2rsng.js` converts SID tunes with the same code.
- **VGM logs** (`.vgm`, gzipped `.vgz`) of Mega Drive / Genesis music open
  too. A VGM log is already what the game wrote to its sound chips, with
  the times, so nothing is emulated: `src/vgm.js` reads the YM2612's and
  SN76489's registers each tick (the log's rate, 60 a second unless it says
  otherwise; the ticks end in the quiet part of the frame, between the
  driver's bursts of writes) and turns them into a song the way a SID tune
  is: channels 1-6 the FM channels, 7-9 the squares, 10 the noise, and the
  DAC's samples, equal ones shared, on channel 11. The YM2612 has this
  synth's shape (4 operators, the same 8 algorithms), so each sound becomes
  an instrument field by field: ratio, detune, level, feedback, the
  envelope from the chip's rates with key scaling, the LFO, the L/R output.
  The log's loop point is the song's loop. Not carried over: SSG-EG
  envelopes, channel 3's separate operator frequencies, and any chip in the
  log not read here. `converters/vgm2rsng.js` converts VGM logs with the same code.
- **Other FM chips in VGM logs** (`src/fm.js`): the YM2151 (OPM, arcade
  boards and the X68000), the YM2413 (OPLL, the Master System's FM unit and
  MSX-MUSIC), the YM3812 (OPL2), YM3526 (OPL), Y8950 (MSX-AUDIO) and YMF262
  (OPL3, with its 4-op mode). The YM2151 maps field by field as the YM2612
  does; the OPL chips' channels go through the General MIDI bank's OPL
  mapping (`wopl.js`), and the YM2413's 15 ROM instruments (as dumped in
  emu2413, MIT) and the game's own are read as OPL registers. Rhythm mode's
  five drums each get a channel. All chips in a log share the 16 channels;
  where a log has more, the notes are packed onto those left and the notice
  says so, with any notes cut short. Not carried over: key scale level, the
  Y8950's ADPCM samples, a second chip of the same kind.
- **NES tunes** (`.nsf`, `.nsfe`) open too, and VGM logs of the NES APU.
  An NSF is a program like a SID tune: it runs on an emulated 2A03 (`src/nes.js`:
  the 6510 of `src/c64.js` without decimal mode, the NSF memory map with
  its 4 KB bank switching, and the APU's length counters, envelopes, sweeps,
  linear counter and DMC), init once and play every frame. Each tick the
  channels are read as they stand: pulse 1, pulse 2, the triangle and the
  noise each a channel, a note at the nearest pitch where a channel starts
  to sound, its envelope restarts or a new pitch holds three ticks, bends
  for quicker pitch changes and sweeps, each sound (duty, envelope, noise
  mode) an instrument with duty changes during a note as patches. The DMC's
  1-bit delta samples (and samples written straight to its level) are
  rendered to 8-bit PCM, equal ones shared, on channel 5. The end and the
  loop are found as for a SID tune; a VGM log's own loop point is its loop.
  Not carried over: expansion chips (VRC6, VRC7, FDS, MMC5, N163, Sunsoft
  5B), the APU's non-linear mix, NSF2 IRQs. `converters/nsf2rsng.js`
  converts NES tunes with the same code.
- **Game Boy music** (`.gbs`) opens too. A GBS file is a game's music code,
  so it runs on an emulated Game Boy (`src/sm83.js`: the SM83 with every
  opcode, the CB ones too, and its interrupts; `src/gb.js`: ROM banked by
  writes to $2000-$3FFF, RAM, the timer and the sound chip), init once with
  the song number, then play each vblank or timer period as the header
  says. `src/gb.js` models the sound chip's frame sequencer (lengths,
  envelopes, channel 1's sweep), reads the four channels each tick and turns
  them into a song the way a SID tune is: channels 1-2 the pulses (duty as
  width, the volume envelope as the instrument's), 3 the wave channel (each
  distinct set of its 32 4-bit samples a shared wavetable, the volume shift
  its level), 4 the noise (the 7-bit LFSR's periodic noise a wavetable of its
  127 steps); sweeps, vibrato and slides are bends, NR51's left/right bits
  the channel's position, NR50 its volume. A file with several songs asks
  which to open. It ends where it repeats itself or falls silent, as a SID
  tune does. VGM logs of the Game Boy (command 0xB3) become songs with the
  same code. Not carried over: rising envelopes start from silence, volume
  changes made by rewriting a playing channel's envelope, and white noise is
  the synth's own. `converters/gbs2rsng.js` converts GBS files with the same code.
- **AY-3-8910 / YM2149 music** (ZX Spectrum 128, Amstrad CPC, MSX, Atari
  ST) opens too: YM files (`.ym`: YM2!, YM3!, YM3b, YM5!, YM6!, the chip's
  registers frame by frame, usually in an LHA archive, unpacked by
  `src/lha.js`), Pro Tracker 3 modules (`.pt3`, played by a PT3 player
  after Sergey Bulba's, note and volume tables of each version) and VGM
  logs of the chip, alone or beside other chips (an MSX's YM2413).
  `src/ay.js` reads the registers each frame the way a SID tune is read:
  channels 1-3 the squares (left, middle, right),
  4 the noise, as loud as the loudest channel mixing it in; a note where a
  channel starts to sound, its volume jumps up again, the envelope restarts
  or (PT3) its pattern has a note; the volume each frame the channel's
  volume. The hardware envelope: a single fall or rise is the instrument's
  decay or attack, a repeating one under 30 Hz a tremolo, a faster one the
  sound itself (the "buzzer": a saw or triangle at its pitch). YM5!/YM6!
  digidrums play on channel 5. Not carried over: a square mixed with a
  buzzer (the buzzer plays alone), the envelope that falls then holds at
  full (full throughout), the YM SID-voice, sinus-SID and sync-buzzer
  effects, Mad Max's (YM2!) own digidrums, a Turbo Sound module's second
  chip. `converters/ym2rsng.js` converts YM files and PT3 modules.
- **SNES music** (`.spc`, a snapshot of the SNES sound module: its 64 KB of
  RAM, the SPC700's registers, the S-DSP's and the ID666 tags) opens too. Like
  a SID tune it is a program: its sound driver runs on an emulated SPC700
  (`src/spc700.js`: every instruction with its cycles, the three timers, the
  ports reading what the main CPU left in them, a stand-in IPL ROM), and only
  what it writes to the S-DSP counts. `src/snes.js` reads the DSP's
  registers each tick (a whole number of periods of the timer the driver
  reads, at most 125 a second, ending before its bursts of writes): the 8
  voices are channels 1-8, a key-on strikes a note at the nearest pitch
  above or below its sample's own, bends follow the pitch, each BRR sample is
  decoded to a 16-bit sample at 32 kHz with its loop (decoded again with the
  filter history it has when it loops), each sample and envelope is an
  instrument (ADSR as attack, decay, sustain, sustain decay; GAIN direct as
  volume, rising as attack, falling as a decay or the release), and VOL L/R
  are the volume and position. The driver runs until it repeats itself,
  falls silent or holds still, or else to its ID666 length and fade; a
  driver whose tempo is a fraction of its timer strikes notes a tick early
  or late from turn to turn, so its loop is found from its notes, and best
  effort lays them on their own grid. Not carried over: echo and its FIR
  filter, pitch modulation and inverted (surround) volumes; the noise
  generator plays as the synth's noise. `converters/spc2rsng.js` converts
  `.spc` files with the same code.
- **Columns:** note (or release), instrument, volume, one effect:
  `0xy` arpeggio, `1xx` / `2xx` pitch slide, `3xx` slide to the note,
  `4xy` vibrato, `Axy` volume slide, `Fxx` tempo. 0, 1, 2, 4 and A last for
  their row: Voices writes a stop on the next row without them.
- **Extra commands:** commands a cell carries besides its columns: pitch
  bends and slides, vibrato, sweeps of an instrument byte or of the 16-bit
  width, patches, tuning, legato, position, a second note. An imported song
  keeps the ones no column holds this way, before or after the note as they
  were; the grid marks such a cell with a pink `*`. **Shift+Enter** or a
  double click opens the cell's extras: each command with named fields,
  placed before or after the note, to change, add, remove or reorder. Unlike
  the effect column, they last until changed, as in the song data.
- **Wavetables and samples:** an operator with wave `wavetable` or
  `sample` plays one of the song's waves (`SMPL`). The box under its
  fields picks one, draws a wavetable with the mouse (shapes, length,
  rounding to a chip's bits, smooth) or shows a sample with its loop (rate,
  root note, loop), and loads a sound file as a new sample. While a song is
  open, `src/waves.js` keeps the waves as a list and an operator's `data_offset`
  as the number of its wave; saving lays them out in `SMPL` again.
- **Help** (`? Help`, <kbd>F1</kbd>): what every instrument field does
  (also on hover over its name), the eight routing algorithms drawn from the
  synth's own table (click one to use it), and the columns, keys and play
  modes.
- **Playing from the middle** starts at once: Voices works out what
  each channel has in force where each order position starts (`chase` in
  `src/chase.js`), the way the song player gets there: instrument, volume (with
  volume slides), note length, legato, tuning, position, vibrato, arpeggio,
  patches, running sweeps with their value and direction, a pending sample
  start, and the tempo. A play from a position begins each channel with the
  commands that set that up. **Play pattern** repeats the position with the
  same commands at the top of every turn (and stops the sweeps the pattern
  started), so every turn starts the same. A position's start is the end of
  the one before; it is worked out on loading and again only for positions
  whose pattern, or one before them, has changed. A note still sounding
  from the position before is not heard, as in other trackers.
  Changing BPM, ticks per beat or ticks per row while a song plays starts
  it again at the next row the same way, with the new timing (the notes
  sounding then are cut).

## Scripts and AI agents

The page is a wrapper on the API in `src/api.js`, which has no browser code:
its buttons and keys edit the song through the API's tools, so a script or an
agent edits it the same way, with the same undo. The tools are `getSong`,
`getPattern`, `getInstrument`, `getWave`, `getReference`, `newSong`,
`openSong`, `saveSong`, `undo`, `setSongInfo`, `setOrder`, `addPattern`,
`setPattern`, `setCells`, `clearCells`, `addInstrument`, `setInstrument`,
`setWavetable` and `setSample`, and three that listen: `analyseAudio`,
`spectrogram` and `renderAudio`; the page adds `play`, `stop` and
`showSpectrogram`. Each checks
its input against its JSON schema and fails with a plain message, changing
nothing; each returns a Promise of plain JSON. The Help window's Scripting
tab lists them with what they do.

- **In the page**, as `document.minoarc.voices`: `version`, `tools`,
  `call(name, input)` and one method per tool. The Minoarc studio sets
  `document.minoarc.studio` beside it; each page makes `document.minoarc`
  only when it is missing.
- **WebMCP**, for browser agents: the page offers the same tools to the first
  of `window.toolManager.registerTool` (the W3C draft),
  `registerTool` on `navigator`, `document` or `window.modelContext`, and
  `provideContext`; `document.minoarc.voices.webmcp` says which (`'toolManager'`,
  `'registerTool'` or `'provideContext'`), or `null`. A tool result is MCP
  content there, with a spectrogram as an image item, and a failing tool gives
  its error as a result.
- **A local MCP server** for Claude Code, on files in one folder:

  ```sh
  claude mcp add minoarc-voices -- node /path/to/voices/mcp/server.js --root /path/to/songs
  ```

  `openSong` and `saveSong` take a `path` inside `--root`; a path that leads
  out of it, also through a symbolic link, is refused, and the server never
  writes through a link. It is written by hand, with no packages.

### Projects

The page keeps songs in the browser, in **projects** that every Minoarc page
shares (`lib/minoarc-store.js`; minoarc/library's
[docs/projects.md](https://github.com/minoarc/library/blob/main/docs/projects.md)
describes them): the address holds
`?project=…&song=…`, so a reload, a bookmark or a second tab lands on the same
song, where it was left. With no project in the address the page lists the
projects kept in this browser to pick from, or takes a new project's name. The dropdown beside **Song** switches between the
project's songs or makes a new one; New and Open… add a song to the project;
Save still writes the `.rsng` to disk. The page tools `listFiles` and
`switchFile` do the same for agents.

### Listening

An agent cannot hear, so the sound tools turn the sound into something it can
read or look at. Each renders the song with the engine itself
(`engine/player.wasm`, as the page plays it, faster than real time and with no
speakers), from an order position, for some positions or seconds, with all
channels or only some (the others keep their tempo changes):

- `analyseAudio` measures each short window: its place in the song (order
  position, pattern, row), loudness, balance, main pitch as a note name and
  cents, and brightness; then the note starts and the whole play's peak and
  clipping. With `channelsApart` each channel is measured alone.
- `spectrogram` draws it as a PNG: time to the right, frequency upwards on a
  log scale, loudness as colour, a dotted line where each order position
  starts. The MCP server returns it as an image; the page's **Spectrogram**
  button (and `showSpectrogram`) shows it in a window, for a screenshot.
- `renderAudio` writes a 16-bit stereo WAV at 48 kHz: a file inside `--root`
  in the MCP server, a download in the page.

## Tests

`npm test` runs `test/rsng.test.mjs` and `test/api.test.mjs`; CI runs both on
every push and pull request. `test/api.test.mjs` checks every tool, bad
input (refused, nothing changed), undo back through every kind of edit byte
for byte, the three WebMCP forms on stand-ins, the MCP server over stdio,
with paths out of its folder refused, and the sound tools on a song of known
notes: the right note in the right rows, each channel alone, silence, the note
starts, a tempo change on a silenced channel, the PNG and the WAV.

`npm test` checks the library: a random song with every column and effect
is read back cell for cell and written again byte for byte the same, and
every song in `test/fixtures/martin-galway/` opens, best effort and exact,
and stays the same when written and read again; its chase, after a pattern
is edited, matches one worked out from scratch, and a play from every
position is a valid song. Modules made in the test (MOD, S3M, XM, IT, with
compressed IT samples) open with their patterns, order, loop and samples,
and best effort and exact import play the same notes at the same times;
modules with more than 16 channels are packed onto 16. The DMXOPL3 bank
converts to the 128 programs and the kit, and a MIDI file made in the test
opens with them. The 6510 does decimal mode, undocumented opcodes and page
crossings as the chip does; SID tunes made in the test (a PSID, the same
music as an RSID on a raster interrupt, and one playing samples through the
volume register) give the same notes, their loop and one shared sample. A VGM
log made in the test, plain and gzipped, gives its FM notes on a grid, its
square, its loop point and one shared DAC sample; logs of the YM2151, the
YM2413 (ROM and own tones, rhythm mode, with an SN76489), the YM3812 and
Y8950, and the YMF262 (a 4-op voice, 17 voices packed onto 16) give their
notes, instruments and loop.
An NSF made in the test
(pulse, triangle, noise and DMC), the same as an NSFe and as a VGM log of
the NES APU, gives its notes, loop and one shared DMC sample. The SM83 does
its flags, DAA, the CB opcodes, interrupts and cycle counts as the chip does;
a GBS file made in the test, and a VGM log of the same Game Boy writes, give
their notes, loop, wavetables, duties and positions. A VGM log of the AY
chip, YM files (plain, stored and lh5-packed in an LHA archive, with a
digidrum) and a PT3 module, all made in the test, give their notes, loop,
buzzer, envelope and noise. The SPC700 does its
arithmetic, decimal and word instructions, flags, cycles and timers as the
chip does; BRR samples decode with their filters and loops; an `.spc` made in
the test keys on two voices with different samples and pitches, and one
with a tempo accumulator has its loop found from its notes and its notes laid
on their own grid. The
command-line converters give the same songs, and the
page's joined copy of the library has the same names and writes the same
bytes as the modules.

## Publishing

Every push to `main` runs the tests, builds `dist/` and deploys it to GitHub
Pages (`.github/workflows/pages.yml`). Pull requests run the tests only.

## Licences

- **Voices, the library, the converters and the tests:** GPL-3.0-only
  (`LICENSE`).
- **`engine/player.wasm`:** a prebuilt binary of the Minoarc audio engine,
  under its own terms (`engine/NOTICE.md`); its source is not published,
  and the GPL does not cover it.
- **`banks/dmxopl3/`:** DMXOPL3 by Shannon Freeman, MIT
  (`banks/dmxopl3/LICENSE`). A song converted from MIDI carries the bank's
  notice in its `LICN`.
- **The YM2413's built-in instruments** in `src/fm.js`: the ROM patch table
  as dumped in emu2413 1.7.1 by Mitsutaka Okazaki (MIT,
  https://github.com/digital-sound-antiques/emu2413).
- **`test/fixtures/martin-galway/`:** Martin Galway's music, GPL-3.0
  (`test/fixtures/martin-galway/README.md`).
