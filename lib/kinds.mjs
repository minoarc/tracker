// SPDX-License-Identifier: GPL-3.0-only
// Minoarc file kinds: the kinds of file a project holds, which app edits
// each, and the addresses that open a file in its app
// (https://minoarc.com/<app>/?project=<id>&<param>=<id>, docs/projects.md).
// Plain JavaScript with no browser API, so Node can use it too.

// label and plural name the kind in lists; one and many are the nouns in a
// sentence ("3 graphics files"); folder is its folder in a project file;
// param its address parameter.
export const KINDS = {
  song: { label: 'Song', plural: 'Songs', one: 'song', many: 'songs', folder: 'songs', ext: '.rsng', app: 'voices', appName: 'Voices', param: 'song' },
  graphics: { label: 'Graphics', plural: 'Graphics', one: 'graphics file', many: 'graphics files', folder: 'graphics', ext: '.rgfx', app: 'pixels', appName: 'Pixels', param: 'graphics' },
};

export const MINOARC_SITE = 'https://minoarc.com/';

function kindInfo(kind) {
  const k = Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : null;
  if (!k) throw new Error(`There is no file kind "${kind}" (the kinds are ${Object.keys(KINDS).join(', ')}).`);
  return k;
}

// The kind of a file on disk, from its extension, or null.
export function kindOfFileName(name) {
  const n = String(name).toLowerCase();
  for (const [kind, k] of Object.entries(KINDS)) if (n.endsWith(k.ext)) return kind;
  return null;
}

// The query string that opens `file` of `project` in the kind's app, with the
// other parameters of `search` kept: '?project=<id>&<param>=<id>', or '' when
// nothing is left. A missing project or file removes its parameter.
export function fileAddress(kind, project, file, search = '') {
  const k = kindInfo(kind), q = new URLSearchParams(search);
  if (project) q.set('project', project); else q.delete('project');
  if (file) q.set(k.param, file); else q.delete(k.param);
  const s = q.toString();
  return s ? '?' + s : '';
}

// The project and file a query string names for the kind's app: { project, file }, each null when missing.
export function readAddress(kind, search) {
  const k = kindInfo(kind), q = new URLSearchParams(search);
  return { project: q.get('project') || null, file: q.get(k.param) || null };
}

// The full address of the kind's app on `site` (default the live site),
// opening `project` and its `file` when given.
export function appUrl(kind, { project, file, site = MINOARC_SITE } = {}) {
  const u = new URL(kindInfo(kind).app + '/', site);
  u.search = fileAddress(kind, project, file);
  return u.href;
}
