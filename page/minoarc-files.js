// SPDX-License-Identifier: GPL-3.0-only
// Files on the person's disk, the same in every Minoarc page: saving through
// the browser's save dialog where it has one (else a download), opening
// through its open dialog (else the page's own file input), and files dropped
// on the page.
// Keep this file the same, byte for byte, in every Minoarc repository.
// A classic script for the browser: it sets globalThis.MinoarcFiles. Node
// tools do not load it; they read and write files themselves.

(function () {
  'use strict';

  const isAbort = (e) => !!e && e.name === 'AbortError';
  // The dialog is there but may not be used here (a frame of another site, no click before it): fall back.
  const isBlocked = (e) => !!e && (e.name === 'SecurityError' || e.name === 'NotAllowedError');
  const extOf = (name) => { const m = /\.[\w-]+$/.exec(name || ''); return m ? m[0].toLowerCase() : ''; };

  // Bytes as a download named `name`.
  function download(bytes, name, type = 'application/octet-stream') {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function writeTo(handle, bytes) {
    const w = await handle.createWritable();
    await w.write(bytes); await w.close();
  }

  // Saves bytes: over `handle` (a file opened or saved before) when it can be
  // written, else through the save dialog, else (no dialog, or one this page
  // may not use) as a download. description and accept ({ mime: ['.ext'] })
  // name the file type in the dialog; accept defaults to the name's extension.
  // Returns { handle, fileName, downloaded }, or null when the person cancels.
  async function save(bytes, { name, description = 'File', accept, handle = null, type } = {}) {
    if (handle && typeof handle.createWritable === 'function') {
      await writeTo(handle, bytes);
      return { handle, fileName: handle.name, downloaded: false };
    }
    if (typeof globalThis.showSaveFilePicker === 'function') {
      try {
        const types = [{ description, accept: accept || { [type || 'application/octet-stream']: [extOf(name)].filter(Boolean) } }];
        const h = await globalThis.showSaveFilePicker({ suggestedName: name, types });
        await writeTo(h, bytes);
        return { handle: h, fileName: h.name, downloaded: false };
      } catch (e) {
        if (isAbort(e)) return null;
        if (!isBlocked(e)) throw e;
      }
    }
    download(bytes, name, type);
    return { handle: null, fileName: name, downloaded: true };
  }

  // Opens one file through the open dialog: { file, handle }, or null when the
  // person cancels. Without the dialog (or one this page may not use) it calls
  // fallback(), which clicks the page's own <input type="file">, and gives null;
  // that input's change handler then opens the file.
  async function open({ description = 'File', accept = {}, fallback } = {}) {
    if (typeof globalThis.showOpenFilePicker === 'function') {
      try {
        const [handle] = await globalThis.showOpenFilePicker({ types: [{ description, accept }] });
        return { file: await handle.getFile(), handle };
      } catch (e) {
        if (isAbort(e)) return null;
        if (!isBlocked(e)) throw e;
      }
    }
    if (fallback) fallback();
    return null;
  }

  // Files dropped on `target` (default the document) go to onFiles(files).
  // Only a drag that carries files is taken, so text can still be dropped in
  // a field. onEnter() and onLeave() show and hide a drop hint. Returns a
  // function that stops listening.
  function onDrop(onFiles, { target = document, onEnter, onLeave } = {}) {
    let depth = 0;
    const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const enter = (e) => { if (hasFiles(e) && depth++ === 0 && onEnter) onEnter(); };
    const leave = (e) => { if (hasFiles(e) && depth > 0 && --depth === 0 && onLeave) onLeave(); };
    const over = (e) => { if (hasFiles(e)) e.preventDefault(); };
    const drop = (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (depth && onLeave) onLeave();
      depth = 0;
      const files = [...e.dataTransfer.files];
      if (files.length) onFiles(files, e);
    };
    const on = [['dragenter', enter], ['dragleave', leave], ['dragover', over], ['drop', drop]];
    for (const [t, f] of on) target.addEventListener(t, f);
    return () => { for (const [t, f] of on) target.removeEventListener(t, f); };
  }

  globalThis.MinoarcFiles = { download, save, open, onDrop };
})();
