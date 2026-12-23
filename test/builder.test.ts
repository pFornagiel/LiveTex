import { after, afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BuildReason, BuildResult, RootBuilder } from '../src/builder';
import { texBinDirs, which } from '../src/engines';
import { PreviewImageCache } from '../src/imageCache';
import { findRoot } from '../src/root';
import { installFakeTex } from './support/fakeTex';
import { closeAll, openDoc, reset, settings } from './support/vscode';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'll-builder-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const mark = (state: string) => `\\pdfinfo{/Subject (STATE-${state})}`;
const main = (state: string, body = '') =>
  `\\pdfobjcompresslevel=0\n\\documentclass{article}\n\\begin{document}\n${mark(state)}\nText ${body}\n\\end{document}\n`;

let cleanup: (() => void)[] = [];
beforeEach(() => { reset(); settings.latexmkArgs = ['-pdf', '-interaction=nonstopmode']; });
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

function newProject(latexmk: string, files: Record<string, string>, images?: PreviewImageCache) {
  const base = fs.mkdtempSync(path.join(tmp, 'p-'));
  const file = (name: string) => path.join(base, 'project', name);
  const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), text); };
  for (const [name, text] of Object.entries(files)) write(name, text);
  const start = () => {
    const b = new RootBuilder(vscode.Uri.file(file('main.tex')), path.join(base, 'storage'),
      async () => ({ kind: 'latexmk', command: latexmk, source: 'test', binDir: path.dirname(latexmk) }),
      { appendLine() { /* quiet */ } } as unknown as vscode.OutputChannel, images);
    cleanup.push(() => b.dispose());
    return b;
  };
  let builder = start();
  const build = (reason: BuildReason) => new Promise<BuildResult>(resolve => {
    const sub = builder.onDone(r => { sub.dispose(); resolve(r); });
    builder.request(reason);
  });
  const pdf = () => fs.readFileSync(path.join(builder.outDir, 'main.pdf'), 'latin1');
  /** Builds and returns the states the PDF was made from. */
  const states = async (reason: BuildReason) => {
    const r = await build(reason);
    assert.ok(r.ok, r.fatal ?? JSON.stringify(r.problems));
    return [...pdf().matchAll(/\(STATE-(\w+)\)/g)].map(m => m[1]).sort().join();
  };
  return { file, write, build, states, pdf, reopen: () => { builder.dispose(); builder = start(); } };
}

const fake = installFakeTex(path.join(tmp, 'bin'));
const real = which('latexmk', texBinDirs()) ?? which('latexmk');

for (const [name, latexmk] of [['stand-in latexmk', fake], ['real latexmk', real]] as const) {
  describe(name, { skip: !latexmk && 'latexmk is not installed' }, () => {
    const project = (files: Record<string, string>, images?: PreviewImageCache) => newProject(latexmk!, files, images);
    const withChapter = { 'main.tex': main('main', '\\input{chapters/one}'), 'chapters/one.tex': mark('old') };

    test('a diff view of the root does not replace its current text', async () => {
      const p = project({ 'main.tex': main('old') });
      const doc = openDoc(p.file('main.tex'), main('old'));
      assert.equal(await p.states('save'), 'old');
      openDoc(p.file('main.tex'), main('old'), { scheme: 'git' }); // same fsPath, committed text
      doc.text = main('new');
      doc.isDirty = true;
      assert.equal(await p.states('change'), 'new', 'while typing');
      assert.equal((await p.build('manual')).clean, false, 'unsaved text is not exported as if it were saved');
      p.write('main.tex', doc.text);
      doc.isDirty = false;
      assert.equal(await p.states('save'), 'new', 'after saving');
      assert.equal(await p.states('manual'), 'new', 'recompiling');
    });

    test('a diff view of an included file does not hide its unsaved text', async () => {
      const p = project(withChapter);
      openDoc(p.file('chapters/one.tex'), mark('new'), { dirty: true });
      openDoc(p.file('chapters/one.tex'), mark('old'), { scheme: 'git' });
      assert.equal(await p.states('manual'), 'main,new');
    });

    test('a file rewritten on disk wins over a buffer that has not reloaded yet', async () => {
      const p = project({ 'main.tex': main('old') });
      openDoc(p.file('main.tex'), main('old'));
      assert.equal(await p.states('open'), 'old');
      p.write('main.tex', main('new'));
      assert.equal(await p.states('external'), 'new');
    });

    test('undoing an edit after a fast preview pass', async () => {
      const p = project({ 'main.tex': main('old') });
      const doc = openDoc(p.file('main.tex'), main('old'));
      assert.equal(await p.states('save'), 'old');
      Object.assign(doc, { text: main('typed'), isDirty: true });
      assert.equal(await p.states('change'), 'typed');
      Object.assign(doc, { text: main('old'), isDirty: false });
      assert.equal(await p.states('save'), 'old');
    });

    test('unsaved edits left in the PDF by the previous session', async () => {
      const p = project({ 'main.tex': main('old') });
      const doc = openDoc(p.file('main.tex'), main('old'));
      assert.equal(await p.states('save'), 'old');
      Object.assign(doc, { text: main('typed'), isDirty: true });
      assert.equal(await p.states('change'), 'typed');
      closeAll(); // window closed, edits discarded
      p.reopen();
      assert.equal(await p.states('open'), 'old');
    });

    test('an included file: compiled unsaved, edited again, then discarded', async () => {
      const p = project(withChapter);
      const doc = openDoc(p.file('chapters/one.tex'), mark('old'));
      assert.equal(await p.states('save'), 'main,old');
      Object.assign(doc, { text: mark('typed'), isDirty: true });
      assert.equal(await p.states('manual'), 'main,typed');
      doc.text = mark('again');
      assert.equal(await p.states('manual'), 'again,main');
      Object.assign(doc, { text: mark('old'), isDirty: false });
      assert.equal(await p.states('manual'), 'main,old');
    });

    test('changed build options and latexmkrc', async () => {
      const ifShell = '\\ifnum\\pdfshellescape=1 (shell on)\\fi';
      const p = project({ 'main.tex': main('x', ifShell) });
      const fresh = async (reason: BuildReason) => !!(await p.build(reason)).pdf;
      assert.equal(await fresh('open'), true);
      assert.equal(await fresh('open'), false);
      settings.shellEscape = true;
      assert.equal(await fresh('open'), true, 'option changed');
      p.write('latexmkrc', '$max_repeat = 4;\n');
      assert.equal(await fresh('external'), true, 'latexmkrc added');
      p.write('latexmkrc', '$max_repeat = 5;\n');
      assert.equal(await fresh('external'), true, 'latexmkrc edited');
      assert.equal(await fresh('external'), false);
    });

    test('nothing is recompiled when nothing changed', async () => {
      const p = project(withChapter);
      openDoc(p.file('main.tex'), withChapter['main.tex']);
      assert.ok((await p.build('open')).pdf);
      for (const reason of ['save', 'external', 'manual'] as const) {
        const r = await p.build(reason);
        assert.equal(r.ok, true, reason);
        assert.equal(r.pdf, undefined, `${reason}: latexmk had nothing to do`);
      }
    });
  });
}

const biber = real && (which('biber', [path.dirname(real)]) ?? which('biber'));
test('real latexmk: a bibliography compiled unsaved, then discarded', { skip: !biber && 'latexmk or biber is not installed' }, async () => {
  const bib = (title: string) => `@book{a, title = {${title}}, author = {Doe, Jane}, year = 2001}\n`;
  const p = newProject(real!, {
    'main.tex': '\\documentclass{article}\\usepackage[backend=biber]{biblatex}\\addbibresource{refs.bib}\n\\begin{document}\\cite{a}\\printbibliography\\end{document}\n',
    'refs.bib': bib('Saved'),
  });
  const doc = openDoc(p.file('refs.bib'), bib('Saved'));
  const title = async () => {
    const r = await p.build('manual');
    return /field\{title\}\{(\w+)\}/.exec(fs.readFileSync(r.pdfPath!.replace(/pdf$/, 'bbl'), 'utf8'))?.[1];
  };
  assert.equal(await title(), 'Saved');
  Object.assign(doc, { text: bib('Typed'), isDirty: true });
  assert.equal(await title(), 'Typed');
  Object.assign(doc, { text: bib('Saved'), isDirty: false });
  assert.equal(await title(), 'Saved');
});

describe('flattened preview images', () => {
  // Enough of a PNG for hasAlpha(): signature, IHDR, 8 bits, RGBA. The "worker" prefixes a copy instead of flattening.
  const png = (state: string, bytes = 20_000) => {
    const b = Buffer.alloc(bytes, ' ');
    b.writeUInt32BE(0x89504e47, 0); b.write('IHDR', 12, 'latin1'); b[24] = 8; b[25] = 6; b[28] = 0;
    b.write(`(STATE-${state})`, 40, 'latin1');
    return b;
  };
  const images = () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'img-'));
    const worker = path.join(dir, 'worker.js');
    fs.writeFileSync(worker, `const fs = require('fs'); const { parentPort } = require('worker_threads');
      parentPort.on('message', ({ id, src, dst }) => { fs.writeFileSync(dst, Buffer.concat([Buffer.from('FLATTENED'), fs.readFileSync(src)])); parentPort.postMessage({ id, ok: true }); });`);
    const cache = new PreviewImageCache(path.join(dir, 'cache'), worker, () => { /* quiet */ });
    const alive = setInterval(() => { /* the worker is unref'd: without this, node exits while it converts */ }, 1000);
    cleanup.push(() => { clearInterval(alive); cache.dispose(); });
    return cache;
  };
  const setup = async () => {
    const cache = images();
    settings.previewImageOptimization = false; // no conversions behind the test's back; prepare() is called below
    const p = newProject(fake, { 'main.tex': main('main', '\\includegraphics{fig.png}') }, cache);
    fs.writeFileSync(p.file('fig.png'), png('old'));
    settings.previewImageOptimization = true;
    await cache.prepare(path.dirname(p.file('fig.png')));
    return { ...p, cache };
  };

  test('are used for previews and replaced by the originals on save', async () => {
    const p = await setup();
    assert.equal(await p.states('external'), 'main,old');
    assert.match(p.pdf(), /FLATTENED/);
    assert.equal(await p.states('save'), 'main,old');
    assert.doesNotMatch(p.pdf(), /FLATTENED/);
    assert.equal((await p.build('external')).pdf, undefined, 'no rebuild just to go back to the preview copies');
  });

  test('are dropped once the image is replaced or deleted', async () => {
    const p = await setup();
    assert.equal(await p.states('external'), 'main,old');
    fs.writeFileSync(p.file('fig.png'), png('small', 2_000)); // too small to be flattened again
    assert.equal(await p.states('external'), 'main,small');
    fs.writeFileSync(p.file('fig.png'), png('big'));
    await p.cache.prepare(path.dirname(p.file('fig.png')));
    const shadow = path.join(tmp, 'shadow');
    assert.deepEqual(p.cache.linkInto(path.dirname(p.file('fig.png')), shadow), ['fig.png']);
    fs.rmSync(p.file('fig.png'));
    assert.deepEqual(p.cache.linkInto(path.dirname(p.file('fig.png')), path.join(tmp, 'shadow2')), []);
  });
});

test('findRoot reads the current text, not the one in a diff view', async () => {
  const p = newProject(fake, { 'old.tex': main('old'), 'main.tex': main('new'), 'part.tex': '% !TEX root = main.tex\n' });
  openDoc(p.file('part.tex'), '% !TEX root = old.tex\n', { scheme: 'git' });
  assert.equal((await findRoot(vscode.Uri.file(p.file('part.tex')))).fsPath, p.file('main.tex'));
});
