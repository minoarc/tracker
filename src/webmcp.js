// SPDX-License-Identifier: GPL-3.0-only
// The API's tools for browser agents, through WebMCP. It reads no browser
// globals itself: the page passes them in as scope { window, document,
// navigator }, so the tests can pass fakes. The forms, tried in this order
// (the same order as the Minoarc studio):
//
//   1. 'toolManager': window.toolManager.registerTool(tool, { signal }), the
//      W3C draft of 14 December 2026, with the title, description, schemas
//      and annotations under naturalLanguageProperties;
//   2. 'modelContext': registerTool(tool) on navigator.modelContext,
//      document.modelContext or window.modelContext, the earlier drafts and
//      the project's own examples;
//   3. 'provideContext': provideContext({ tools }) on the first of those that
//      has it, the oldest previews.
//
// Returns the form used, or null when the browser has none of them.

export const WEBMCP_OUTPUT_SCHEMA = { type: 'object' };

export function registerWebMcp(api, scope = {}, signal) {
  const win = scope.window || {}, doc = scope.document || {}, nav = scope.navigator || {};
  const run = (name) => async (input) => api.call(name, input || {});
  const tm = win.toolManager;
  if (tm && typeof tm.registerTool === 'function') {
    for (const t of api.tools) {
      const p = tm.registerTool({
        name: t.name,
        execute: run(t.name),
        naturalLanguageProperties: { title: t.title, description: t.description, inputSchema: t.inputSchema,
          outputSchema: WEBMCP_OUTPUT_SCHEMA, annotations: { readOnlyHint: !!t.readOnly } },
      }, signal ? { signal } : {});
      if (p && typeof p.catch === 'function') p.catch(() => {});   // a refused tool must not stop the page
    }
    return 'toolManager';
  }
  const contexts = [nav.modelContext, doc.modelContext, win.modelContext].filter(Boolean);
  const older = (t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
    annotations: { readOnlyHint: !!t.readOnly }, execute: run(t.name) });
  const mc = contexts.find((c) => typeof c.registerTool === 'function');
  if (mc) {
    for (const t of api.tools) {
      const r = mc.registerTool(older(t));
      if (r && typeof r.catch === 'function') r.catch(() => {});
      if (signal && r && typeof r.unregister === 'function') signal.addEventListener('abort', () => r.unregister());
    }
    return 'modelContext';
  }
  const pc = contexts.find((c) => typeof c.provideContext === 'function');
  if (pc) {
    pc.provideContext({ tools: api.tools.map(older) });
    return 'provideContext';
  }
  return null;
}
