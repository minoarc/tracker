// SPDX-License-Identifier: GPL-3.0-only
// Minoarc WebMCP: offers an app's tool table to AI agents in the browser,
// through WebMCP where the browser has it, and turns a tool's result into MCP
// content for WebMCP and for the apps' Node MCP servers.
//
// It reads no browser globals itself: the page passes them in as scope
// { window, document, navigator }, so tests can pass fakes and Node can load
// it. WebMCP is young and its shape has changed between browser versions, so
// registerWebMcp looks for these forms in turn and uses the first it finds:
//
//   toolManager     window.toolManager.registerTool(tool, { signal }), the W3C
//                   draft, with the title, description, schemas and
//                   annotations under naturalLanguageProperties; each tool is
//                   removed again by aborting its signal;
//   registerTool    registerTool(tool) on the first of navigator.modelContext,
//                   document.modelContext and window.modelContext that has
//                   it, one call a tool;
//   provideContext  provideContext({ tools }) on the first of those that has
//                   it, all at once (the oldest previews).
//
// `api` is { tools, call(name, input) }: each tool is { name, title,
// description, inputSchema, readOnly }, and a WebMCP call goes through
// api.call, so it is checked, undone and redrawn like every other call.

const WEBMCP_PNG_DATA_URL = 'data:image/png;base64,';

// A tool's result as MCP content: a picture as an image item the model sees,
// rather than base64 in text it cannot look at, and the rest as JSON text and
// structured content. A picture is a PNG data URL in `dataUrl` (Pixels) or
// base64 PNG data in `png` (Voices).
export function mcpContent(r) {
  if (r && typeof r === 'object') {
    const url = typeof r.dataUrl === 'string' && r.dataUrl.startsWith(WEBMCP_PNG_DATA_URL);
    if (url || typeof r.png === 'string') {
      const { [url ? 'dataUrl' : 'png']: data, ...rest } = r;
      return { content: [{ type: 'image', data: url ? data.slice(WEBMCP_PNG_DATA_URL.length) : data, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(rest) }], structuredContent: rest };
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r };
}

const webmcpErrorText = (e) => (e && e.message ? e.message : String(e));

// Registers the API's tools. `signal` (optional) unregisters them when it is
// aborted, as unregister() does. Returns { form, tools, ready, unregister }:
// form is 'toolManager', 'registerTool', 'provideContext' or null without
// WebMCP; tools is how many were offered; ready settles once the browser has
// answered every registration. A tool the browser refuses does not stop the
// rest, and a tool that fails gives its error as a result, not a throw.
export function registerWebMcp(api, scope = {}, signal) {
  const win = scope.window || {}, doc = scope.document || {}, nav = scope.navigator || {};
  const call = (t, input) => api.call(t.name, input || {});
  const settle = (list) => Promise.allSettled(list.map((p) => Promise.resolve(p)));
  const done = (form, ready, unregister) => {
    let gone = false;
    const once = () => { if (!gone) { gone = true; unregister(); } };
    if (signal) { if (signal.aborted) once(); else signal.addEventListener('abort', once, { once: true }); }
    return { form, tools: api.tools.length, ready, unregister: once };
  };

  const tm = win.toolManager;
  if (tm && typeof tm.registerTool === 'function') {
    const stop = new AbortController();
    const ready = settle(api.tools.map((t) => {
      try {
        return tm.registerTool({
          name: t.name,
          execute: async (input) => { try { return await call(t, input); } catch (e) { return { error: webmcpErrorText(e) }; } },
          naturalLanguageProperties: { title: t.title, description: t.description, inputSchema: t.inputSchema,
            outputSchema: { type: 'object' }, annotations: { readOnlyHint: !!t.readOnly } },
        }, { signal: stop.signal });
      } catch (e) { return Promise.reject(e); }
    }));
    if (typeof tm.waitForToolsUntil === 'function') tm.waitForToolsUntil(ready);
    return done('toolManager', ready, () => stop.abort());
  }

  const contexts = [nav.modelContext, doc.modelContext, win.modelContext].filter(Boolean);
  const mcpTool = (t) => ({
    name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: !!t.readOnly },
    execute: async (input) => {
      try { return mcpContent(await call(t, input)); } catch (e) { return { content: [{ type: 'text', text: webmcpErrorText(e) }], isError: true }; }
    },
  });

  const mc = contexts.find((c) => typeof c.registerTool === 'function');
  if (mc) {
    const handles = api.tools.map((t) => { try { return mc.registerTool(mcpTool(t)); } catch (e) { return Promise.reject(e); } });
    const ready = settle(handles);
    return done('registerTool', ready, () => {
      api.tools.forEach((t, i) => {
        const h = handles[i];
        if (h && typeof h.unregister === 'function') h.unregister();
        else if (typeof mc.unregisterTool === 'function') mc.unregisterTool(t.name);
      });
    });
  }

  const pc = contexts.find((c) => typeof c.provideContext === 'function');
  if (pc) {
    let r;
    try { r = pc.provideContext({ tools: api.tools.map(mcpTool) }); } catch (e) { r = Promise.reject(e); }
    return done('provideContext', settle([r]), () => {
      if (typeof pc.clearContext === 'function') pc.clearContext(); else pc.provideContext({ tools: [] });
    });
  }

  return { form: null, tools: 0, ready: Promise.resolve([]), unregister: () => {} };
}
