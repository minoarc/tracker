// SPDX-License-Identifier: GPL-3.0-only
// The command line of a Minoarc converter: one input file, -o/--output, -h/--help and named options.
//
// Pure: it reads only the arguments it is given and throws on a mistake, so
// the converter decides how to report it (print the message, exit 1).
//
//   const args = parseArgs(process.argv.slice(2), { usage: USAGE, options: {
//     '--exact': 'flag',                       // opt.exact = true
//     '--name': 'text',                        // opt.name = the next argument
//     '--seconds': positive,                   // opt.seconds = positive(value, opt, '--seconds')
//   } });
//   if (args.help) return console.log(USAGE);
//   const { input, opt } = args;
//
// An option's key is its name without the dashes, in camelCase (--skip-empty is
// opt.skipEmpty). A function option is given (value, opt, name) and its result is
// stored, unless it returns undefined (it may fill opt itself, as a list or a map).

const keyOf = (name) => name.replace(/^-+/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export function parseArgs(argv, { usage, options = {}, defaults = {} }) {
  const spec = { '-o': 'text', '--output': 'text', ...options };
  const opt = { ...defaults };
  let input = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true, input, opt };
    const kind = Object.hasOwn(spec, a) ? spec[a] : null;
    const key = a === '-o' ? 'output' : keyOf(a);
    if (kind === 'flag') opt[key] = true;
    else if (kind === 'text' || typeof kind === 'function') {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      const v = argv[++i];
      if (kind === 'text') opt[key] = v;
      else { const r = kind(v, opt, a); if (r !== undefined) opt[key] = r; }
    } else if (kind !== null) throw new Error(`parseArgs: ${a} has no kind 'flag', 'text' or a function`);
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}\n${usage}`);
    else if (input === null) input = a;
    else throw new Error(usage);
  }
  if (input === null) throw new Error(usage);
  return { help: false, input, opt };
}

// A number above 0, for options such as --seconds.
export function positive(value, opt, name) {
  const v = Number(value);
  if (!(v > 0)) throw new Error(`${name} needs a number above 0`);
  return v;
}

// The same text options for every converter that writes a song or graphics file's notes.
export const TEXT_OPTIONS = { '--name': 'text', '--auth': 'text', '--licn': 'text', '--desc': 'text' };
