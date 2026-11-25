import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { DocComment, offsetAt, positionAt } from '../src/commentAnchors';
import { planSync, PlanInput, RemoteSnapshot } from '../src/commentSync';
import type { RemoteThread, RemoteUser } from '../src/overleafWeb';

const ROOT = path.resolve('/work/paper');
const MAIN = path.join(ROOT, 'main.tex');
const TEXT = '\\section{Intro}\nThe Gaussian integral is a very impotant thingy.\nSee Knuth for details.\n';
const DOC = 'd'.repeat(24);
const T1 = 'a'.repeat(24);
const ada: RemoteUser = { first_name: 'Ada', last_name: 'Lovelace' };
const bob: RemoteUser = { first_name: 'Bob' };

const at = (s: string) => TEXT.indexOf(s);
const slice = (c: DocComment, text = TEXT) => text.slice(offsetAt(text, c.start), offsetAt(text, c.end));

function snapshot(threads: Record<string, RemoteThread>, anchors: { t: string; quote: string; text?: string }[] = [], text = TEXT): RemoteSnapshot {
  return {
    threads,
    anchors: anchors.map(a => ({ threadId: a.t, docId: DOC, path: 'main.tex', quote: a.quote, offset: (a.text ?? text).indexOf(a.quote) })),
    docs: new Map([['main.tex', { docId: DOC, path: 'main.tex', text, version: 42 }]]),
  };
}

function localComment(quote: string, extra: Partial<DocComment> = {}): DocComment {
  return {
    id: 'L1', file: MAIN, start: positionAt(TEXT, at(quote)), end: positionAt(TEXT, at(quote) + quote.length), snippet: quote,
    author: 'me', body: 'Fix typo', created: 10, replies: [], ...extra,
  };
}

const linked = (extra: Partial<DocComment> = {}, synced = { body: 'Fix typo', resolved: false }) =>
  localComment('impotant', { overleaf: { threadId: T1, docId: DOC, messageId: 'm1', synced }, ...extra });

const thread = (extra: Partial<RemoteThread> = {}, messages = [{ id: 'm1', content: 'Fix typo', timestamp: 10, user: ada }]): RemoteThread =>
  ({ messages, ...extra });

function run(local: DocComment[], remote: RemoteSnapshot, deletedRemote: { threadId: string; docId: string }[] = [], localText = TEXT) {
  let n = 0;
  const input: PlanInput = { root: ROOT, local: { comments: local, deletedRemote }, remote, localText: f => f === MAIN ? localText : undefined, newThreadId: () => `new${++n}`.padEnd(24, '0') };
  return planSync(input);
}

test('an Overleaf comment shows up locally on its passage, with author and replies', () => {
  const p = run([], snapshot({ [T1]: thread({}, [
    { id: 'm1', content: 'Typo here', timestamp: 1, user: ada }, { id: 'm2', content: 'Agreed', timestamp: 2, user: bob },
  ]) }, [{ t: T1, quote: 'impotant' }]));
  assert.equal(p.comments.length, 1);
  const c = p.comments[0];
  assert.equal(slice(c), 'impotant');
  assert.deepEqual([c.author, c.body, c.replies.map(r => `${r.author}: ${r.body}`)], ['Ada Lovelace', 'Typo here', ['Bob: Agreed']]);
  assert.deepEqual(c.overleaf, { threadId: T1, docId: DOC, messageId: 'm1', synced: { body: 'Typo here', resolved: false } });
  assert.deepEqual(p.actions, []);
});

test('a local comment is created on Overleaf where its text is in Overleaf\'s copy', () => {
  const remoteText = '% added on Overleaf\n' + TEXT;
  const p = run([localComment('Knuth', { replies: [{ id: 'r1', author: 'me', body: 'and TAOCP', created: 11 }], resolved: true })], snapshot({}, [], remoteText));
  assert.deepEqual(p.actions, [{
    kind: 'createThread', localId: 'L1', threadId: p.comments[0].overleaf!.threadId, docId: DOC, version: 42,
    offset: remoteText.indexOf('Knuth'), quote: 'Knuth', body: 'Fix typo', replies: [{ replyId: 'r1', body: 'and TAOCP' }], resolved: true,
  }]);
  assert.deepEqual(p.comments[0].overleaf?.synced, { body: 'Fix typo', resolved: true });
});

test('a local comment whose text is not on Overleaf yet waits, with a note', () => {
  const p = run([localComment('Knuth')], snapshot({}, [], TEXT.replace('Knuth', 'Lamport')));
  assert.deepEqual(p.actions, []);
  assert.equal(p.comments[0].overleaf, undefined);
  assert.match(p.notes[0], /not in Overleaf's copy yet/);
});

test('replies: new Overleaf replies come down, new local replies go up', () => {
  const local = linked({ replies: [{ id: 'r-local', author: 'me', body: 'Mine', created: 30 }] });
  const p = run([local], snapshot({ [T1]: thread({}, [
    { id: 'm1', content: 'Fix typo', timestamp: 10, user: ada }, { id: 'm2', content: 'Theirs', timestamp: 20, user: bob },
  ]) }, [{ t: T1, quote: 'impotant' }]));
  assert.deepEqual(p.comments[0].replies.map(r => r.body), ['Theirs', 'Mine']);
  assert.deepEqual(p.actions, [{ kind: 'postReply', localId: 'L1', threadId: T1, replyId: 'r-local', body: 'Mine' }]);
});

test('a reply that was posted but not recorded is matched by its text instead of being posted twice', () => {
  const local = linked({ replies: [{ id: 'r-local', author: 'me', body: 'Mine', created: 30 }] });
  const p = run([local], snapshot({ [T1]: thread({}, [
    { id: 'm1', content: 'Fix typo', timestamp: 10, user: ada }, { id: 'm9', content: 'Mine', timestamp: 31, user: ada },
  ]) }, [{ t: T1, quote: 'impotant' }]));
  assert.deepEqual(p.actions, []);
  assert.equal(p.comments[0].replies.length, 1);
  assert.equal(p.comments[0].replies[0].messageId, 'm9');
});

test('resolved: the side that changed wins; if both changed, Overleaf wins', () => {
  const a = [{ t: T1, quote: 'impotant' }];
  let p = run([linked({ resolved: true })], snapshot({ [T1]: thread() }, a));
  assert.deepEqual(p.actions, [{ kind: 'setResolved', localId: 'L1', threadId: T1, docId: DOC, resolved: true }]);
  p = run([linked()], snapshot({ [T1]: thread({ resolved: true }) }, a));
  assert.equal(p.comments[0].resolved, true);
  assert.deepEqual(p.actions, []);
  p = run([linked({ resolved: true }, { body: 'Fix typo', resolved: true })], snapshot({ [T1]: thread({ resolved: false }) }, a));
  assert.equal(p.comments[0].resolved, undefined, 'reopened on Overleaf');
});

test('body edits: local edit is sent; Overleaf edit comes down; both -> Overleaf', () => {
  const a = [{ t: T1, quote: 'impotant' }];
  let p = run([linked({ body: 'Fix the typo please' })], snapshot({ [T1]: thread() }, a));
  assert.deepEqual(p.actions, [{ kind: 'editMessage', localId: 'L1', threadId: T1, messageId: 'm1', body: 'Fix the typo please' }]);
  p = run([linked()], snapshot({ [T1]: thread({}, [{ id: 'm1', content: 'Edited online', timestamp: 10, user: ada }]) }, a));
  assert.equal(p.comments[0].body, 'Edited online');
  p = run([linked({ body: 'Local edit' })], snapshot({ [T1]: thread({}, [{ id: 'm1', content: 'Online edit', timestamp: 10, user: ada }]) }, a));
  assert.equal(p.comments[0].body, 'Online edit');
  assert.deepEqual(p.actions, []);
});

test('deleted on Overleaf -> deleted locally; deleted locally -> deleted on Overleaf', () => {
  let p = run([linked()], snapshot({ [T1]: thread() }));   // still there, without anchor? kept
  assert.equal(p.comments.length, 1, 'a thread whose anchor is gone but still exists is kept');
  p = run([linked(), localComment('Knuth', { id: 'L2' })], snapshot({}, []));
  assert.deepEqual(p.comments.map(c => c.id), ['L2'], 'the synced one is removed, the unsynced one stays');
  p = run([], snapshot({ [T1]: thread() }, [{ t: T1, quote: 'impotant' }]), [{ threadId: T1, docId: DOC }]);
  assert.deepEqual(p.actions, [{ kind: 'deleteThread', threadId: T1, docId: DOC }]);
  assert.equal(p.comments.length, 0, 'not re-created from Overleaf');
  p = run([], snapshot({}), [{ threadId: T1, docId: DOC }]);
  assert.deepEqual(p.actions, []);
  assert.ok(p.sentTombstones.has(T1), 'already gone: nothing to send, tombstone cleared');
});

test('an empty answer from Overleaf does not wipe several synced comments', () => {
  const p = run([linked(), linked({ id: 'L2', overleaf: { threadId: 'b'.repeat(24), docId: DOC, synced: { body: 'x', resolved: false } } })], snapshot({}));
  assert.equal(p.comments.length, 2);
  assert.match(p.notes.join(), /kept locally/);
});

test('the local anchor follows Overleaf\'s when the text moved', () => {
  const localText = '% new line\n' + TEXT;
  const c = linked({ start: positionAt(localText, 0), end: positionAt(localText, 3) });
  const p = run([c], snapshot({ [T1]: thread() }, [{ t: T1, quote: 'impotant' }]), [], localText);
  assert.equal(slice(p.comments[0], localText), 'impotant');
  assert.ok(p.moved.has('L1'));
});

test('planning does not modify its input', () => {
  const local = [linked({ resolved: true })];
  const before = structuredClone(local);
  run(local, snapshot({ [T1]: thread({}, [{ id: 'm1', content: 'X', timestamp: 1, user: ada }]) }, [{ t: T1, quote: 'impotant' }]));
  assert.deepEqual(local, before);
});
