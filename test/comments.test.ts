import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import {
  applyChanges, Change, DocComment, findNearest, offsetAt, parseStore, Pos, positionAt, reanchor, serializeStore, shiftPos,
} from '../src/commentAnchors';

const P = (line: number, character: number): Pos => ({ line, character });
const ins = (at: Pos, text: string): Change => ({ range: { start: at, end: at }, text });
const del = (start: Pos, end: Pos): Change => ({ range: { start, end }, text: '' });

/** Applies `changes` to `text` the way VS Code does (each relative to the original text, last change first). */
function edit(text: string, changes: Change[]): string {
  for (const ch of changes) text = text.slice(0, offsetAt(text, ch.range.start)) + ch.text + text.slice(offsetAt(text, ch.range.end));
  return text;
}
const slice = (text: string, c: { start: Pos; end: Pos }) => text.slice(offsetAt(text, c.start), offsetAt(text, c.end));

function comment(text: string, snippet: string, extra: Partial<DocComment> = {}): DocComment {
  const at = text.indexOf(snippet);
  return {
    id: 'c1', file: '/p/main.tex', start: positionAt(text, at), end: positionAt(text, at + snippet.length),
    snippet, author: 'A', body: 'b', created: 1, replies: [], ...extra,
  };
}

const DOC = '\\section{Intro}\nThe Gaussian integral is a very impotant thingy\n\\begin{equation}\n';

test('typing before the anchor on the same line shifts it right', () => {
  const c = comment(DOC, 'impotant');
  const ch = [ins(P(1, 4), 'well-known ')];
  assert.equal(applyChanges(c, ch), true);
  assert.equal(slice(edit(DOC, ch), c), 'impotant');
});

test('lines inserted above move the anchor down; edits below leave it alone', () => {
  const c = comment(DOC, 'impotant thingy');
  const above = [ins(P(0, 0), '% one\n% two\n')];
  applyChanges(c, above);
  assert.deepEqual([c.start.line, c.end.line], [3, 3]);
  const text = edit(DOC, above);
  assert.equal(slice(text, c), 'impotant thingy');
  assert.equal(applyChanges(c, [ins(P(4, 0), 'x')]), false);
});

test('typing inside the anchor grows it; typing right at its end does not', () => {
  const c = comment(DOC, 'impotant thingy');
  const inside = [ins(P(1, c.start.character + 4), 'r')];   // impo|tant -> important
  applyChanges(c, inside);
  let text = edit(DOC, inside);
  assert.equal(slice(text, c), 'important thingy');
  const atEnd = [ins(c.end, '!')];
  const before = { ...c.end };
  applyChanges(c, atEnd);
  text = edit(text, atEnd);
  assert.deepEqual(c.end, before);
  assert.ok(!slice(text, c).endsWith('!'));
});

test('deleting text that contains the whole anchor collapses it to the deletion point', () => {
  const c = comment(DOC, 'impotant');
  applyChanges(c, [del(P(1, 0), P(2, 0))]);
  assert.deepEqual(c.start, P(1, 0));
  assert.deepEqual(c.end, P(1, 0));
});

test('a multi-change batch (end of document first) keeps the anchor on its text', () => {
  const c = comment(DOC, 'thingy');
  const batch = [ins(P(2, 0), '% after\n'), ins(P(1, 0), '>> '), ins(P(0, 0), '% top\n')];
  applyChanges(c, batch);
  assert.equal(slice(edit(DOC, batch), c), 'thingy');
});

test('shiftPos handles a replacement that spans lines', () => {
  // "ab\ncd\nef" with "b\ncd\ne" replaced by "X": a position on the last line moves up two lines.
  assert.deepEqual(shiftPos(P(2, 2), { range: { start: P(0, 1), end: P(2, 1) }, text: 'X' }), P(0, 3));
});

test('findNearest picks the occurrence closest to the old position', () => {
  const text = 'foo bar foo bar foo';
  assert.equal(findNearest(text, 'foo', 9), 8);
  assert.equal(findNearest(text, 'foo', 100), 16);
  assert.equal(findNearest(text, 'zzz', 0), -1);
  assert.equal(findNearest(text, '', 0), -1);
});

test('reanchor follows a passage moved by an outside edit, and leaves a matching anchor alone', () => {
  const c = comment(DOC, 'impotant thingy');
  assert.equal(reanchor(c, DOC), false);
  const pulled = '% merged from Overleaf\n\n' + DOC;
  assert.equal(reanchor(c, pulled), true);
  assert.equal(slice(pulled, c), 'impotant thingy');
  assert.equal(reanchor(c, 'nothing like it'), false, 'keeps the old position when the text is gone');
});

test('offsetAt / positionAt round-trip and clamp to the line end', () => {
  for (let i = 0; i <= DOC.length; i++) assert.equal(offsetAt(DOC, positionAt(DOC, i)), i);
  assert.equal(offsetAt(DOC, P(0, 999)), DOC.indexOf('\n'));
  assert.equal(offsetAt(DOC, P(99, 0)), DOC.length);
});

test('store file round-trips with folder-relative, forward-slash paths', () => {
  const folder = path.resolve('/work/paper');
  const c = comment(DOC, 'thingy', { file: path.join(folder, 'chapters', 'intro.tex'), resolved: true,
    replies: [{ id: 'r1', author: 'B', body: 'ok', created: 2, messageId: 'm2' }],
    overleaf: { threadId: 't1', docId: 'd1', messageId: 'm1', synced: { body: 'b', resolved: true } } });
  const data = { comments: [c], deletedRemote: [{ threadId: 't9', docId: 'd1' }] };
  const json = serializeStore(data, folder);
  assert.match(json, /"file": "chapters\/intro.tex"/);
  assert.deepEqual(parseStore(json, folder), data);
  assert.ok(!serializeStore({ comments: [], deletedRemote: [] }, folder).includes('deletedRemote'), 'empty list is left out');
});

test('parseStore skips malformed entries instead of failing', () => {
  const json = JSON.stringify({ version: 1, comments: [
    null, { id: 'x' }, { id: 'y', file: 'a.tex', start: { line: -1, character: 0 }, end: { line: 0, character: 0 } },
    { id: 'ok', file: 'a.tex', start: { line: 1, character: 2 }, end: { line: 1, character: 5 }, replies: [null, { id: 'r' }] },
  ] });
  const list = parseStore(json, '/w').comments;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'ok');
  assert.deepEqual(list[0].replies.map(r => r.id), ['r']);
  assert.deepEqual(parseStore('{}', '/w'), { comments: [], deletedRemote: [] });
});
