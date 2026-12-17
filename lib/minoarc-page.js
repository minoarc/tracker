// SPDX-License-Identifier: GPL-3.0-only
// The dialogs every Minoarc editor page has: the help dialog with its tabs, and "changed in another tab".
// Keep this file the same, byte for byte, in every Minoarc repository.
// A classic script for the browser: it sets globalThis.MinoarcPage. The page
// keeps the dialogs' markup (ids below); this wires them.
//
//   help = MinoarcPage.helpDialog({ tabs: { Drawing: () => html, ... }, first: 'Drawing' })
//     help.open(tab?)   opens it on a tab (else the one last shown); help.render() redraws it
//   ask = MinoarcPage.elsewhereDialog({ onLoad, onKeep })
//     ask.show()        when the open file was changed in another tab; Escape does not close it
//   MinoarcPage.NEWER_STORE: the message for MinoarcStore.open's "a newer page changed the store"

(function () {
  'use strict';
  const byId = (id) => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`MinoarcPage: this page has no #${id}`);
    return el;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  // #help with its tab buttons (#h-tabs), body (#h-body) and close buttons (#h-x, #h-close).
  // tabs: name -> a function giving that tab's HTML, called each time it is shown.
  function helpDialog({ tabs, first, dialog = 'help', tabsEl = 'h-tabs', bodyEl = 'h-body', closers = ['h-x', 'h-close'] }) {
    let tab = first || Object.keys(tabs)[0];
    const render = () => {
      byId(tabsEl).innerHTML = Object.keys(tabs).map((t) => `<button type="button" data-t="${esc(t)}" class="${t === tab ? 'sel' : ''}">${esc(t)}</button>`).join('');
      byId(bodyEl).innerHTML = tabs[tab]();
    };
    const open = (t) => { if (t) tab = t; render(); byId(dialog).showModal(); };
    for (const c of closers) byId(c).onclick = () => byId(dialog).close();
    byId(tabsEl).onclick = (e) => { const b = e.target.closest('button'); if (b) { tab = b.dataset.t; render(); } };
    return { open, render, get tab() { return tab; } };
  }

  // #elsewhere with #ew-load and #ew-keep: the file open here was changed in another tab.
  // The dialog closes before onLoad or onKeep runs; Escape does not close it, so one of them always does.
  function elsewhereDialog({ onLoad, onKeep, dialog = 'elsewhere', load = 'ew-load', keep = 'ew-keep' }) {
    byId(dialog).oncancel = (e) => e.preventDefault();
    byId(load).onclick = () => { byId(dialog).close(); onLoad(); };
    byId(keep).onclick = () => { byId(dialog).close(); onKeep(); };
    return { show: () => byId(dialog).showModal(), get open() { return byId(dialog).open; } };
  }

  globalThis.MinoarcPage = { helpDialog, elsewhereDialog, NEWER_STORE: 'A newer Minoarc page changed the project store: reload this page.' };
})();
