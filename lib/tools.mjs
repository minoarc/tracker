// SPDX-License-Identifier: GPL-3.0-only
// A Minoarc app's tool table as an API: the one shape that the page, WebMCP
// (webmcp.mjs) and the local MCP servers all call. A tool is
// { name, title, description, inputSchema, readOnly, run(input, ctx) }; its
// input is checked against its schema before it runs, and every result is
// plain JSON. Plain JavaScript with no browser API, so Node can use it too.

// ---------------------------------------------------------------- input schemas

// Builders for the part of JSON Schema the tools use.
export const schema = {
  int: (description, minimum, maximum, def) => ({ type: 'integer', description, minimum, maximum, ...(def !== undefined && { default: def }) }),
  num: (description, minimum, maximum, def) => ({ type: 'number', description, minimum, maximum, ...(def !== undefined && { default: def }) }),
  bool: (description, def) => ({ type: 'boolean', description, ...(def !== undefined && { default: def }) }),
  str: (description, extra) => ({ type: 'string', description, ...extra }),
  list: (items, description, extra) => ({ type: 'array', items, ...(description && { description }), ...extra }),
  obj: (properties, required = [], description) => ({ type: 'object', ...(description && { description }), properties, required, additionalProperties: false }),
  oneOf: (choices, description) => ({ oneOf: choices, ...(description && { description }) }),
};

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
export const TYPE_WORDS = { integer: 'a whole number', number: 'a number', string: 'a string', boolean: 'true or false', array: 'a list', object: 'an object', null: 'null' };
const shown = (v) => (typeof v === 'string' && v.length > 60 ? JSON.stringify(v.slice(0, 57) + '...') : JSON.stringify(v));

// The value checked against a schema (type, enum, minimum, maximum,
// maxLength, minItems, maxItems, items, properties, required,
// additionalProperties: false, default, oneOf), as a copy with the defaults
// filled in. Throws an Error that names the field and says what is wrong.
export function checkInput(s, v, where = 'input') {
  if (s.oneOf) {
    const errors = [];
    for (const c of s.oneOf) { try { return checkInput(c, v, where); } catch (e) { errors.push([c, e.message]); } }
    // the message of the choice of the value's own type says what is wrong with it
    const t = typeOf(v), own = errors.find(([c]) => c.type && [].concat(c.type).some((x) => x === t || (x === 'number' && t === 'integer')));
    throw new Error((own || errors[errors.length - 1])[1]);
  }
  const types = [].concat(s.type || []), t = typeOf(v);
  if (types.length && !types.includes(t) && !(t === 'integer' && types.includes('number')))
    throw new Error(`${where} must be ${types.map((x) => TYPE_WORDS[x] || x).join(' or ')}${t === 'undefined' ? '' : `, not ${shown(v)}`}.`);
  if (s.enum && !s.enum.includes(v)) throw new Error(`${where} must be one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')}, not ${shown(v)}.`);
  if (t === 'integer' || t === 'number') {
    if (!Number.isFinite(v)) throw new Error(`${where} must be a finite number.`);
    const lo = s.minimum, hi = s.maximum;
    if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi))
      throw new Error(`${where} must be ${lo !== undefined && hi !== undefined ? `from ${lo} to ${hi}` : lo !== undefined ? `${lo} or more` : `${hi} or less`}, not ${v}.`);
  }
  if (t === 'string' && s.maxLength !== undefined && v.length > s.maxLength) throw new Error(`${where} is ${v.length} characters long; ${s.maxLength} at most.`);
  if (t === 'array') {
    if (s.minItems !== undefined && v.length < s.minItems) throw new Error(`${where} needs at least ${s.minItems} item${s.minItems > 1 ? 's' : ''}.`);
    if (s.maxItems !== undefined && v.length > s.maxItems) throw new Error(`${where} has ${v.length} items; ${s.maxItems} at most.`);
    return s.items ? v.map((x, i) => checkInput(s.items, x, `${where}[${i}]`)) : v.slice();
  }
  if (t === 'object' && (s.properties || s.additionalProperties === false)) {
    const props = s.properties || {}, out = {};
    for (const k of Object.keys(v)) {
      if (v[k] === undefined) continue;
      if (k in props) out[k] = checkInput(props[k], v[k], `${where}.${k}`);
      else if (s.additionalProperties === false) throw new Error(`${where} has no field "${k}"; its fields are ${Object.keys(props).join(', ') || 'none'}.`);
      else out[k] = v[k];
    }
    for (const k of s.required || []) if (out[k] === undefined) throw new Error(`${where}.${k} is required${props[k] && props[k].description ? ': ' + props[k].description : '.'}`);
    for (const [k, p] of Object.entries(props)) if (out[k] === undefined && p.default !== undefined) out[k] = p.default;
    return out;
  }
  return v;
}

// ---------------------------------------------------------------- the API object

// Plain JSON: typed arrays as lists, nothing a host could keep a reference to.
export const plainJson = (v) => JSON.parse(JSON.stringify(v, (k, x) => (ArrayBuffer.isView(x) ? Array.from(x) : x)));

// What the outside sees of a tool: no run function.
export const toolInfo = (t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, readOnly: !!t.readOnly });

// The API over a tool table: { version, app, tools, call(name, input), and one method a tool }.
//   tools        the table; names must be camelCase ASCII and unique
//   context()    what each run gets as its second argument (default {})
//   transaction(name, run)  wraps every tool that changes something (not
//                readOnly, not bare): take an undo step, run, redraw, and
//                roll back when it throws. Default: just run.
// A result that is an object is returned as plain JSON; nothing becomes {},
// and any other value becomes { result }.
export function makeToolApi({ tools, version, app, context = () => ({}), transaction = (name, run) => run() }) {
  const byName = new Map();
  for (const t of tools) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(t.name)) throw new Error(`Tool name ${t.name} is not camelCase ASCII.`);
    if (byName.has(t.name)) throw new Error(`Tool ${t.name} is defined twice.`);
    if (typeof t.run !== 'function') throw new Error(`Tool ${t.name} has no run function.`);
    byName.set(t.name, t);
  }
  const api = { version, ...(app && { app }), tools: tools.map(toolInfo) };
  api.call = async (name, input = {}) => {
    const t = byName.get(name);
    if (!t) throw new Error(`There is no tool "${name}". The tools are: ${[...byName.keys()].join(', ')}.`);
    const args = checkInput(t.inputSchema, input ?? {}, 'input');
    const ctx = context(t);
    const r = t.readOnly || t.bare ? await t.run(args, ctx) : await transaction(name, () => t.run(args, ctx));
    return plainJson(r === undefined ? {} : r && typeof r === 'object' && !Array.isArray(r) ? r : { result: r });
  };
  for (const t of tools) api[t.name] = (input) => api.call(t.name, input);
  return api;
}
