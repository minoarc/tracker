# Minoarc projects in the browser

Status: **draft.** Voices follows it (minoarc/voices, branch `projects`). This is the shared contract between the
Minoarc Voices (https://minoarc.com/voices/, repo minoarc/voices) and the
Minoarc studio (https://minoarc.com/studio/, repo minoarc/studio). Both pages
are served from minoarc.com, so they see the same browser storage, and they
must read and write it the same way. A change to this file is made in both
repositories on the same day.

## The idea

A **project** is a named folder of work kept in the browser. It holds any
number of **files**: songs (`.rsng`, made in Voices) and graphics
(`.rgfx`, made in the studio), and later other kinds. A project made in
Voices shows up in the studio and the other way round.

```
IndexedDB "minoarc"  (on minoarc.com, shared by every Minoarc page)
├── projects   { id, name, created, updated }
└── files      { id, project, kind, name, fileName, bytes, dirty, view, handle, created, updated }
                 kind: "song" (.rsng, Voices) | "graphics" (.rgfx, studio) | …

https://minoarc.com/voices/                         → pick or make a project
https://minoarc.com/voices/?project=k3x9q2fa        → its newest song
https://minoarc.com/voices/?project=k3x9q2fa&song=7mwd4c1z
https://minoarc.com/studio/?project=k3x9q2fa&graphics=p0v8n6ts
```

## Storage

One IndexedDB database named **`minoarc`**, version **1**, with two object
stores. Nothing else in it; no `localStorage` for work.

### `projects` (keyPath `id`)

| field | type | meaning |
|---|---|---|
| `id` | string | 8 characters from `0-9a-z`, random (`crypto.getRandomValues`), never reused |
| `name` | string | shown to the person; may repeat |
| `created`, `updated` | number | `Date.now()`; `updated` is set whenever one of its files changes |

### `files` (keyPath `id`; index `project` on `project`)

| field | type | meaning |
|---|---|---|
| `id` | string | as for projects |
| `project` | string | the project's id |
| `kind` | string | `"song"` or `"graphics"`; a page lists and opens only its own kinds and leaves the others untouched |
| `name` | string | shown in the page's list (a song's own name, a graphics file's name) |
| `fileName` | string | the name it gets when saved to disk, e.g. `theme.rsng` |
| `bytes` | Uint8Array | the whole file, exactly as saved to disk (`.rsng`, `.rgfx`) |
| `dirty` | boolean | changed since last saved to disk |
| `view` | object | the owning page's own state (cursor, zoom, selected tab …); plain JSON, only the owning page reads it |
| `handle` | FileSystemFileHandle or null | the disk file it was opened from or saved to, so Save writes there again (the browser may ask once for permission after a reload) |
| `created`, `updated` | number | `Date.now()` |

Rules:

- A page writes a file record about 0.4 s after the last change (debounced),
  and at once on `pagehide`. It writes the whole record.
- A page never reads or changes another kind's `bytes` or `view`. Deleting a
  project deletes all its files, of every kind, so the delete dialog says how
  many of each kind go with it.
- Opening the database: `indexedDB.open('minoarc', 1)`; `onupgradeneeded`
  creates every store and index of the current version, from whatever version
  is there. On `versionchange` the page closes its connection and asks for a
  reload. A new version is made only in this file first, then in both pages.
- Each page calls `navigator.storage.persist()` once, so the browser does not
  clear the work when the disk runs low. Files on disk stay the safe copy.

### Telling other tabs

A `BroadcastChannel('minoarc')` carries `{ type, project, file, tab }` with
`type` one of `"file-changed"`, `"file-deleted"`, `"project-changed"`,
`"project-deleted"`, and `tab` a random id of the sending tab. A tab that has
the same file open, and gets `file-changed` from another tab, shows a warning
("changed in another tab: reload it, or keep yours and overwrite it") and
does not save over it until the person chooses. Lists (projects, files) redraw
on any message.

## The pages

### No project in the address: pick or make one

`https://minoarc.com/<page>/` with no `project` shows a **Projects** dialog:
the projects kept in this browser, newest first, each with its count of this
page's files and the day it last changed, and below them a name and **Create
project** (green). Picking a project opens it; creating one makes it and goes
on in it. With no projects in the browser the dialog is **New project**, the
name and the button only. It cannot be closed any other way. With an unknown
`project` in the address, the same dialog says that project is not in this
browser.

Every page shows the same dialog: `browser/minoarc-picker.js` in minoarc/library,
`MinoarcPicker.ask({ kind, one, many, unknown })`, which resolves with the
project picked or made (Voices: `kind: 'song'`, `one: 'song'`, `many: 'songs'`;
Pixels: `kind: 'graphics'`, `one: 'graphics file'`, `many: 'graphics files'`).

Renaming, deleting, exporting and importing projects belong to the project
manager, https://minoarc.com/studio/; the editors only pick or make one.

### In a project

The address is kept up to date with `history.replaceState`, so a reload, a
bookmark or a second tab lands in the same place:

- Voices: `?project=<id>&song=<id>`
- the studio: `?project=<id>&graphics=<id>`

With a project but no file id, the page opens the project's newest file of its
kind, or makes a new one when there is none. The project's name is shown in the
left panel, above the file list.

Voices' file list: a dropdown right beside the **SONG** header in the
left panel, listing the project's songs by name, with **New song** at the end.
Choosing one switches to it (the undo history goes with the song it belongs
to; a switch starts a fresh history). A delete button (red) beside it removes
the current song after a dialog.

The studio does the same with its own header and graphics files.

File buttons in a project:

- **New**: a new file in the project (the current one is kept).
- **Open…**: reads a file from disk into a **new** file in the project.
- **Save / Save as…**: write the current file to disk as today; `dirty` is cleared.

## For agents (the API)

Switching files is a page matter, so it is page tools beside `play` and
`stop`, in each page's `document.minoarc.<page>` and WebMCP:

- `listFiles` → `{ project: { id, name }, files: [{ id, name, fileName, dirty, updated, open }] }`,
  the open project's files of this page's kind, oldest first
- `switchFile { id }` → `{ id, name }` (Voices: songs; studio: graphics)

In a project, the page's own "new" and "open" tools (Voices' `newSong`
and `openSong`) add a file to the project; they never replace one.
Project tools (`listProjects`, `newProject`, …) belong to the project manager.

The local MCP servers keep working on a folder (`--root`), which is their
project; they do not read the browser's database.

## Open questions

1. Export and import of a whole project (one file holding all its songs and
   graphics), for moving it to another browser or machine: the project manager.
2. The studio's work kept today under `localStorage['minoarc-studio']`: moved
   on first load into a new project named after its file, then removed.
3. Whether deleting is final, or a file or project goes to a "deleted" list for some days.

## Code

`browser/minoarc-store.js` in minoarc/library is the store: a classic script that sets
`globalThis.MinoarcStore` (`open`, `newId`, `persist`, `listen`, `tell`,
projects: `listProjects`, `getProject`, `newProject`, `renameProject`,
`deleteProject`; files: `listFiles`, `getFile`, `putFile`, `deleteFile`,
`countFiles`). Every Minoarc page keeps a byte-for-byte copy of it.
