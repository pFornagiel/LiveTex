import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dropStaleOutputs, LatexmkInputs } from '../src/latexmkState';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-state-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const inputs = (o: Partial<LatexmkInputs> = {}): LatexmkInputs => ({ args: ['-pdf'], unsaved: [], flattened: [], ...o });

/** An output directory after a completed latexmk run with `built`. */
function outputs(built?: LatexmkInputs) {
  const dir = fs.mkdtempSync(path.join(tmp, 'o-'));
  const file = (ext: string) => path.join(dir, `main.${ext}`);
  const run = (ext: string, at = 1000) => { fs.writeFileSync(file(ext), ''); fs.utimesSync(file(ext), at, at); };
  const done = built && dropStaleOutputs(dir, 'main', built);
  run('fdb_latexmk'); run('pdf'); run('aux');
  done?.();
  const left = (next: LatexmkInputs) => { const finish = dropStaleOutputs(dir, 'main', next); return { files: ['fdb_latexmk', 'pdf', 'aux'].filter(e => fs.existsSync(file(e))), finish }; };
  return { file, run, left };
}

const ALL = ['fdb_latexmk', 'pdf', 'aux'], NO_PDF = ['fdb_latexmk', 'aux'], RESTART = ['aux'];

test('dropStaleOutputs: keeps everything for the same inputs', () => {
  const o = outputs(inputs({ unsaved: ['b.tex', 'a.tex'], flattened: ['x.png'] }));
  assert.deepEqual(o.left(inputs({ unsaved: ['a.tex', 'b.tex'], flattened: ['x.png', 'y.png'] })).files, ALL);
});

test('dropStaleOutputs: starts over when the database describes another setup', () => {
  assert.deepEqual(outputs(undefined).left(inputs()).files, RESTART, 'outputs of unknown origin');
  assert.deepEqual(outputs(inputs()).left(inputs({ unsaved: ['a.tex'] })).files, RESTART);
  assert.deepEqual(outputs(inputs({ unsaved: ['a.bib'] })).left(inputs()).files, RESTART);
  assert.deepEqual(outputs(inputs()).left(inputs({ args: ['-pdf', '-shell-escape'] })).files, RESTART);
  assert.deepEqual(outputs(inputs({ latexmkrc: 'a' })).left(inputs({ latexmkrc: 'b' })).files, RESTART);
});

test('dropStaleOutputs: only the PDF goes when something else wrote it or a flattened image is no longer used', () => {
  const o = outputs(inputs());
  o.run('pdf', 2000);
  assert.deepEqual(o.left(inputs()).files, NO_PDF);
  assert.deepEqual(outputs(inputs({ flattened: ['x.png'] })).left(inputs()).files, NO_PDF);
});

test('dropStaleOutputs: an interrupted run is not trusted, a skipped one keeps describing the old PDF', () => {
  const o = outputs(inputs());
  o.left(inputs()); // never finished
  assert.deepEqual(o.left(inputs()).files, RESTART);

  const q = outputs(inputs());
  q.left(inputs({ flattened: ['x.png'] })).finish(); // latexmk had nothing to do: the PDF still has the originals
  assert.deepEqual(q.left(inputs()).files, ALL);
});
