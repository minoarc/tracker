// SPDX-License-Identifier: GPL-3.0-only
// The project picker every Minoarc page shows when its address names no project, or one this browser does not have: the projects kept in this browser, newest first, to pick from, and a name to start a new one (docs/projects.md).
// Keep this file the same, byte for byte, in every Minoarc repository.
// A classic script: it sets globalThis.MinoarcPicker. It uses the page's own
// dialog, .sub, input and button.add.primary styles, the MinoarcStore
// (minoarc-store.js) loaded before it, and text.mjs's formatDate for the days.

(function () {
  'use strict';

  // The day a project last changed, as text.mjs's formatDate writes it: the page
  // passes it as date, or loads text.mjs as globalThis.MinoarcText first.
  const dateOf = (date) => {
    const f = date || (globalThis.MinoarcText && globalThis.MinoarcText.formatDate);
    if (typeof f !== 'function') throw new Error('MinoarcPicker: pass date (text.mjs formatDate), or load MinoarcText first');
    return f;
  };

  // What the dialog says, without the page: { title, what, items: [{ id, name, meta, title }] }.
  // projects as MinoarcStore.listProjects gives them, newest first; counts[i] as
  // countFiles(projects[i].id); kind the page's file kind ('song', 'graphics');
  // one and many its file noun ('song', 'songs'); unknown a project id the
  // address asked for that is not in this browser, or null; date text.mjs's formatDate.
  function texts({ projects, counts, kind, one, many, unknown, date }) {
    const day = dateOf(date);
    const missing = unknown ? `There is no project ${unknown} in this browser. ` : '';
    const any = projects.length > 0;
    return {
      title: any ? 'Projects' : 'New project',
      what: missing + (any
        ? `Pick a project kept in this browser to work on its ${many}.`
        : `A project keeps your ${many} in this browser, so they are still here when you come back. Give it a name.`),
      items: projects.map((p, i) => {
        const n = (counts[i] && counts[i][kind]) || 0;
        return { id: p.id, name: p.name, meta: `${n} ${n === 1 ? one : many} · ${day(p.updated)}`, title: `Open ${p.name}` };
      }),
    };
  }

  const CSS = `
#minoarc-picker { width: min(480px, calc(100vw - 32px)); }
#minoarc-picker .mp-list { display: flex; flex-direction: column; gap: 4px; max-height: 50vh; overflow: auto; margin: 0 0 14px; }
#minoarc-picker .mp-list button { display: flex; justify-content: space-between; gap: 12px; text-align: left; padding: 6px 10px; }
#minoarc-picker .mp-list .meta { color: var(--dim); font-size: 12px; white-space: nowrap; }
#minoarc-picker input { width: 100%; box-sizing: border-box; }
#minoarc-picker .mp-row { display: flex; justify-content: flex-end; margin-top: 12px; }`;

  // The dialog, made once in the page.
  function dialog() {
    let d = document.getElementById('minoarc-picker');
    if (d) return d;
    const style = document.createElement('style');
    style.id = 'minoarc-picker-style';
    style.textContent = CSS;
    document.head.appendChild(style);
    d = document.createElement('dialog');
    d.id = 'minoarc-picker';
    d.innerHTML = `<h3 class="mp-title"></h3><p class="sub mp-what"></p><div class="mp-list" hidden></div>
<form method="dialog" class="mp-form"><p class="sub mp-newhead" hidden>Or start a new project:</p>
<input class="mp-name" maxlength="80" placeholder="My project" autocomplete="off" aria-label="New project name">
<div class="mp-row"><button type="submit" class="add primary mp-ok">Create project</button></div></form>`;
    document.body.appendChild(d);
    return d;
  }

  // Ask for the project to work in; resolves with the project picked or made.
  // The dialog closes only on a choice.
  async function ask({ store = globalThis.MinoarcStore, kind, one, many, unknown = null, date }) {
    dateOf(date);
    const projects = await store.listProjects();
    const counts = await Promise.all(projects.map((p) => store.countFiles(p.id)));
    const t = texts({ projects, counts, kind, one, many, unknown, date });
    const d = dialog(), $ = (c) => d.querySelector('.' + c);
    $('mp-title').textContent = t.title;
    $('mp-what').textContent = t.what;
    $('mp-list').hidden = $('mp-newhead').hidden = !projects.length;
    return new Promise((resolve) => {
      let chosen = null;
      $('mp-list').replaceChildren(...t.items.map((it, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.title = it.title;
        const name = document.createElement('span'), meta = document.createElement('span');
        name.textContent = it.name;
        meta.className = 'meta';
        meta.textContent = it.meta;
        b.append(name, meta);
        b.onclick = () => { chosen = projects[i]; d.close(); };
        return b;
      }));
      d.oncancel = (e) => e.preventDefault();
      d.onclose = () => { if (chosen) resolve(chosen); else d.showModal(); };   // a browser may close it on Escape all the same
      $('mp-form').onsubmit = async (e) => {
        e.preventDefault();
        try { chosen = await store.newProject($('mp-name').value.trim() || 'My project'); d.close(); }
        catch (err) { $('mp-what').textContent = `Cannot make the project: ${err.message}`; }
      };
      $('mp-name').value = '';
      d.showModal();
      (projects.length ? $('mp-list').firstElementChild : $('mp-name')).focus();
    });
  }

  globalThis.MinoarcPicker = { texts, ask };
})();
