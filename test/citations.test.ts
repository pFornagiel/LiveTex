import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { editedDefinition, parseKeys, projectFiles } from '../src/citations';

const keys = (file: string, text: string, def: boolean) => {
  const refs = parseKeys(file, text);
  for (const r of refs) assert.equal(text.slice(r.start, r.end), r.key);
  return refs.filter(r => r.def === def).map(r => r.key);
};
const cited = (text: string) => keys('a.tex', text, false);

test('citation commands of LaTeX, natbib and biblatex', () => {
  assert.deepEqual(cited('\\cite{a} \\cite[p.~3]{b, c} \\citep*[see][{[1]}]{d} \\nocite{*} \\nocite{e}'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(cited('\\parencite{a}\\Textcite{b}\\footfullcite{c}\\cites[1]{d}[2]{e,f} \\newcite{g}'), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(cited('\\volcite[see]{2}[5]{a}\\citefield{b}{title}\\cite{%\n  c,\n  DBLP:conf/x+y}'), ['a', 'b', 'c', 'DBLP:conf/x+y']);
});

test('text that only looks like a citation is left alone', () => {
  assert.deepEqual(cited('\\citestyle{plain}\\newcommand{\\x}[1]{\\cite{#1}}\\citetext{text}\\cite{open'), []);
  assert.deepEqual(cited('% \\cite{a}\n50\\% \\cite{b}\\\\% \\cite{c}\n\\verb|\\cite{d}|\\begin{verbatim}\\cite{e}\\end{verbatim}\\cite{f}'), ['b', 'f']);
});

test('definitions in bibliographies and thebibliography', () => {
  const bib = '@string{x = "y"}\n@comment{no,}\n@Book{ knuth ,\n title={a @b{c,}},\n ids = {k1, k2}}\n@inbook(part,\n crossref = {knuth})\n@misc{,\n}\n';
  assert.deepEqual(keys('r.bib', bib, true), ['knuth', 'k1', 'k2', 'part', '']);
  assert.deepEqual(keys('r.bib', bib, false), ['knuth']);
  assert.deepEqual(keys('a.tex', '\\bibitem{a} \\bibitem[Knuth(84)]{b}', true), ['a', 'b']);
});

test('only an edit inside one key counts as renaming it', () => {
  const edit = (from: string, to: string, ...changes: [number, number][]) =>
    editedDefinition(parseKeys('r.bib', from), parseKeys('r.bib', to), changes.map(([rangeOffset, rangeLength]) => ({ rangeOffset, rangeLength })));
  const src = '@book{aa,}\n@book{bb,}';
  assert.equal(edit(src, '@book{aa,}\n@book{bbc,}', [19, 0]), 1);
  assert.equal(edit(src, '@book{,}\n@book{bb,}', [6, 2]), 0);
  assert.equal(edit(src, '@misc{cc,}\n@book{bb,}', [0, 10]), -1);          // the entry was replaced
  assert.equal(edit(src, src + '\n@book{aa,}', [21, 0]), -1);              // an entry was pasted
  assert.equal(edit(src, '@book{ax,}\n@book{bx,}', [7, 1], [18, 1]), -1);
});

test('project files: nested inputs, imports, local packages and bibliographies', () => {
  const at = (f: string) => path.resolve('/p', f);
  const files = new Map(Object.entries({
    'main.tex': '\\documentclass{article}\\usepackage{amsmath,local}\\input{ch/one}\\import{sub/}{two}\n%\\input{unused}\n\\bibliography{refs,more}',
    'local.sty': '\\addbibresource{pkg.bib}', 'pkg.bib': '', 'refs.bib': '', 'more.bib': '', 'unused.tex': '',
    'ch/one.tex': '\\input{ch/deep.tex}\\input{\\macro}', 'ch/deep.tex': '\\input{main}', 'sub/two.tex': '\\addbibresource[glob=false]{own.bib}', 'sub/own.bib': '',
  }).map(([f, t]) => [at(f), t]));
  assert.deepEqual([...projectFiles(at('main.tex'), f => files.get(f))].sort(), [...files.keys()].filter(f => !f.endsWith('unused.tex')).sort());
});
