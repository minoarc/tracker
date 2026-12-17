// SPDX-License-Identifier: GPL-3.0-only
// The server side of the Model Context Protocol for a tool API (tools.mjs): one JSON-RPC 2.0 message in, the answer out.
//
// An app's local MCP server (mcp/server in Voices and Pixels) is this
// handler over its own tools, read from stdin and written to stdout one
// message a line (the stdio transport, serveMcpLines). It does no I/O of its
// own: the streams are handed to it, so it runs and is tested anywhere.
// Results become MCP content as WebMCP's do (webmcp.mjs: a picture as an
// image, the rest as JSON text); a tool that throws gives an error result
// the client reads, not a protocol error.

import { mcpContent } from './webmcp.mjs';

// The protocol versions answered, newest first; a client asking for another gets the newest.
export const MCP_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// A tool's MCP annotations from its readOnly flag; an app with more to say passes its own.
export const mcpToolAnnotations = (t) => ({ title: t.title, readOnlyHint: !!t.readOnly, destructiveHint: !t.readOnly, idempotentHint: !!t.readOnly, openWorldHint: false });

// handle(msg) for the tools of api ({ tools, call }): the answer, or null for a notification.
// handle.tools is the list tools/list gives.
export function makeMcpHandler({ api, name, title, version, instructions, annotations = mcpToolAnnotations, protocols = MCP_PROTOCOLS }) {
  const tools = api.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: annotations(t) }));
  const known = new Set(tools.map((t) => t.name));
  async function handle(msg) {
    const isObj = msg && typeof msg === 'object' && !Array.isArray(msg);
    const id = isObj && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request: a JSON-RPC 2.0 message with a method is expected.');
    if (!('id' in msg)) return null;             // notifications/initialized, notifications/cancelled, ...: nothing to answer
    const params = msg.params ?? {};
    if (typeof params !== 'object' || Array.isArray(params)) return fail(-32602, 'params must be an object.');
    try {
      switch (msg.method) {
        case 'initialize': {
          const asked = params.protocolVersion;
          return reply({ protocolVersion: protocols.includes(asked) ? asked : protocols[0], capabilities: { tools: { listChanged: false } },
            serverInfo: { name, title, version: String(version) }, ...(instructions && { instructions }) });
        }
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools });
        case 'tools/call': {
          if (typeof params.name !== 'string') return fail(-32602, 'tools/call needs params.name, the tool\'s name.');
          if (!known.has(params.name)) return fail(-32602, `There is no tool "${params.name}".`);
          if (params.arguments !== undefined && (typeof params.arguments !== 'object' || params.arguments === null || Array.isArray(params.arguments)))
            return fail(-32602, 'params.arguments must be an object.');
          try { return reply(mcpContent(await api.call(params.name, params.arguments ?? {}))); } catch (e) {
            return reply({ content: [{ type: 'text', text: e && e.message ? e.message : String(e) }], isError: true });
          }
        }
        default: return fail(-32601, `Method not found: ${msg.method}.`);
      }
    } catch (e) {
      return fail(-32603, e && e.message ? e.message : String(e));
    }
  }
  handle.tools = tools;
  return handle;
}

// The stdio transport: messages one a line on input (anything with on('data') and on('end'),
// such as process.stdin), each answer one line through write. Messages are handled one at a
// time, in order, since the tools share one open file. A batch (an array) gets an array back.
// onEnd runs once input has ended and every answer is written.
export function serveMcpLines(handle, { input, write, log = () => {}, onEnd = () => {} }) {
  const send = (m) => { if (m) write(JSON.stringify(m) + '\n'); };
  let queue = Promise.resolve(), buffer = '';
  const take = (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { msg = undefined; }
    queue = queue.then(async () => {
      if (msg === undefined) return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: a line is not JSON.' } });
      if (!Array.isArray(msg)) return send(await handle(msg));
      if (!msg.length) return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request: an empty batch.' } });
      const out = (await Promise.all(msg.map((m) => handle(m)))).filter(Boolean);
      if (out.length) send(out);
    }).catch((e) => log(`internal error: ${e && e.stack || e}`));
  };
  if (input.setEncoding) input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) { take(buffer.slice(0, i).replace(/\r$/, '')); buffer = buffer.slice(i + 1); }
  });
  input.on('end', () => { take(buffer); buffer = ''; queue.then(onEnd); });
}
