// SPDX-License-Identifier: GPL-3.0-only
// Minoarc projects in the browser: the shared IndexedDB "minoarc" that every
// Minoarc page on minoarc.com reads and writes the same way (docs/projects.md).
// Keep this file the same, byte for byte, in every Minoarc repository; change
// the layout only in docs/projects.md first, then here, then in every page.
// A classic script: it sets globalThis.MinoarcStore.

(function () {
  'use strict';
  const DB_NAME = 'minoarc', DB_VERSION = 1, CHANNEL = 'minoarc';
  const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
  let opening = null;

  // 8 random characters from 0-9a-z.
  function newId() {
    const b = crypto.getRandomValues(new Uint8Array(8));
    return Array.from(b, (v) => ID_CHARS[v % 36]).join('');
  }

  const done = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  // The database, opened once; every store and index of the current version is made on upgrade.
  function open(onVersionChange) {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        const files = db.objectStoreNames.contains('files') ? req.transaction.objectStore('files') : db.createObjectStore('files', { keyPath: 'id' });
        if (!files.indexNames.contains('project')) files.createIndex('project', 'project');
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); opening = null; if (onVersionChange) onVersionChange(); };
        resolve(db);
      };
      req.onerror = () => { opening = null; reject(req.error); };
      req.onblocked = () => reject(new Error('Another Minoarc tab holds an older version of the project store: close it and reload.'));
    });
    return opening;
  }

  async function run(stores, mode, f) {
    const db = await open();
    const tx = db.transaction(stores, mode);
    const result = f(tx);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('aborted')); });
    return result instanceof IDBRequest ? result.result : result;
  }

  // ---------------------------------------------------------------- projects
  const listProjects = () => run(['projects'], 'readonly', (tx) => tx.objectStore('projects').getAll())
    .then((list) => list.sort((a, b) => b.updated - a.updated));
  const getProject = (id) => run(['projects'], 'readonly', (tx) => tx.objectStore('projects').get(id));
  async function newProject(name) {
    const now = Date.now(), p = { id: newId(), name: String(name || 'Untitled project'), created: now, updated: now };
    await run(['projects'], 'readwrite', (tx) => tx.objectStore('projects').put(p));
    tell({ type: 'project-changed', project: p.id });
    return p;
  }
  async function renameProject(id, name) {
    const p = await getProject(id);
    if (!p) throw new Error('No such project.');
    Object.assign(p, { name: String(name), updated: Date.now() });
    await run(['projects'], 'readwrite', (tx) => tx.objectStore('projects').put(p));
    tell({ type: 'project-changed', project: id });
    return p;
  }
  // A project and all its files, of every kind.
  async function deleteProject(id) {
    await run(['projects', 'files'], 'readwrite', (tx) => {
      tx.objectStore('projects').delete(id);
      const files = tx.objectStore('files');
      files.index('project').openKeyCursor(IDBKeyRange.only(id)).onsuccess = (e) => {
        const c = e.target.result;
        if (c) { files.delete(c.primaryKey); c.continue(); }
      };
    });
    tell({ type: 'project-deleted', project: id });
  }

  // ---------------------------------------------------------------- files
  // A project's files, newest first; of one kind when kind is given.
  const listFiles = (project, kind) => run(['files'], 'readonly', (tx) => tx.objectStore('files').index('project').getAll(IDBKeyRange.only(project)))
    .then((list) => list.filter((f) => !kind || f.kind === kind).sort((a, b) => b.updated - a.updated));
  const getFile = (id) => run(['files'], 'readonly', (tx) => tx.objectStore('files').get(id));
  // Writes the whole record (id, project, kind, name, fileName, bytes, dirty, view, handle, created, updated)
  // and marks its project changed.
  async function putFile(f) {
    const now = Date.now();
    const rec = Object.assign({ created: now, dirty: false, view: {}, handle: null }, f, { updated: now });
    if (!rec.id) rec.id = newId();
    await run(['projects', 'files'], 'readwrite', (tx) => {
      tx.objectStore('files').put(rec);
      const ps = tx.objectStore('projects');
      ps.get(rec.project).onsuccess = (e) => { const p = e.target.result; if (p) { p.updated = now; ps.put(p); } };
    });
    tell({ type: 'file-changed', project: rec.project, file: rec.id });
    return rec;
  }
  async function deleteFile(id) {
    const f = await getFile(id);
    if (!f) return;
    await run(['files'], 'readwrite', (tx) => tx.objectStore('files').delete(id));
    tell({ type: 'file-deleted', project: f.project, file: id });
  }
  // How many files of each kind a project has: { song: 2, graphics: 1 }.
  async function countFiles(project) {
    const n = {};
    for (const f of await listFiles(project)) n[f.kind] = (n[f.kind] || 0) + 1;
    return n;
  }

  // ---------------------------------------------------------------- other tabs
  const TAB = newId();
  let channel = null;
  const listeners = [];
  function ensureChannel() {
    if (channel || typeof BroadcastChannel === 'undefined') return;
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e) => { if (e.data && e.data.tab !== TAB) for (const f of listeners) f(e.data); };
  }
  function tell(msg) { ensureChannel(); if (channel) channel.postMessage(Object.assign({}, msg, { tab: TAB })); }
  // f({ type, project, file, tab }) for every message from another tab.
  function listen(f) { ensureChannel(); listeners.push(f); }

  // Ask the browser to keep the store when the disk runs low; once.
  let persisted = false;
  function persist() {
    if (persisted || !navigator.storage || !navigator.storage.persist) return;
    persisted = true;
    navigator.storage.persist().catch(() => {});
  }

  globalThis.MinoarcStore = {
    DB_NAME, DB_VERSION, TAB, newId, open, persist, listen, tell,
    listProjects, getProject, newProject, renameProject, deleteProject,
    listFiles, getFile, putFile, deleteFile, countFiles,
  };
})();
