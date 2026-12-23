import * as fs from 'fs';
import * as path from 'path';

// Stand-ins for pdflatex and latexmk, so the build logic is tested where TeX isn't installed (CI). The "PDF" is the
// source text with its \input and \includegraphics files. What matters is that latexmk decides like the real one:
// it looks up the paths its last run read, a path that is now missing doesn't count as changed, and options and
// the latexmkrc aren't tracked. builder.test.ts runs the same scenarios on the real latexmk when there is one.
const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), root = args[args.length - 1];
const opt = name => (args.find(a => a.startsWith(name + '=')) || '').slice(name.length + 1);
const out = opt('-output-directory') || opt('-outdir');
const file = ext => path.join(out, path.parse(root).name + ext);
const md5 = f => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
const isLatexmk = path.basename(__filename) === 'latexmk';
if (isLatexmk && fs.existsSync(file('.pdf')) && fs.existsSync(file('.fdb_latexmk'))) {
  const db = JSON.parse(fs.readFileSync(file('.fdb_latexmk'), 'utf8'));
  if (Object.entries(db).every(([f, sum]) => !fs.existsSync(f) || md5(f) === sum)) { console.log('Nothing to do'); process.exit(0); }
}
const read = [];
const find = name => process.env.TEXINPUTS.split(path.delimiter).filter(Boolean)
  .map(d => path.join(d.replace(/\/\/$/, ''), name)).find(f => fs.existsSync(f));
const expand = f => {
  read.push(f);
  return fs.readFileSync(f, 'utf8').replace(/\\(?:input|includegraphics)\{([^}]*)\}/g, (_, n) => expand(find(n) || find(n + '.tex')));
};
const rc = args[args.indexOf('-r') + 1];
const extra = '\n' + args.filter(a => a === '-shell-escape').join() + (args.includes('-r') ? fs.readFileSync(rc, 'utf8') : '');
fs.writeFileSync(file('.pdf'), expand(path.resolve(root)) + extra);
fs.writeFileSync(file('.aux'), '');
if (isLatexmk) fs.writeFileSync(file('.fdb_latexmk'), JSON.stringify(Object.fromEntries(read.map(f => [f, md5(f)]))));
`;

/** Writes both programs into `dir` and returns the path of latexmk. */
export function installFakeTex(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['pdflatex', 'latexmk']) fs.writeFileSync(path.join(dir, name), SCRIPT, { mode: 0o755 });
  return path.join(dir, 'latexmk');
}
