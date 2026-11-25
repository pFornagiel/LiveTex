// Two-way sync between LiveTex review comments and Overleaf's review panel: the decisions only. planSync() compares
// the local comments with a snapshot of the Overleaf project and returns the new local list plus the requests to
// send to Overleaf; overleafComments.ts fetches the snapshot and runs the requests. No vscode imports (unit-tested).
//
// Rules:
//  - Threads are matched by Overleaf thread id (comment.overleaf.threadId); messages by Overleaf message id.
//  - New on one side -> created on the other. Deleted on one side -> deleted on the other (local deletions of synced
//    threads are remembered as tombstones until sent).
//  - Body and resolved state: whichever side differs from the last synced state changed; if both did, Overleaf wins.
//  - Authors and replies come from Overleaf for synced threads.
//  - Positions: Overleaf's anchor (quoted text + offset) is found in the local file; a local comment is anchored on
//    Overleaf where its quoted text is found in Overleaf's copy of the file. If the text is not there (files not
//    synced yet), the comment waits for a later sync.
import * as path from 'path';
import { DocComment, findNearest, offsetAt, positionAt, RemoteTombstone, StoreData } from './commentAnchors';
import type { RemoteThread } from './overleafWeb';
import { userName } from './overleafWeb';

export interface RemoteAnchor { threadId: string; docId: string; path: string; quote: string; offset: number }
export interface RemoteDoc { docId: string; path: string; text: string; version: number }
export interface RemoteSnapshot {
  threads: Record<string, RemoteThread>;
  anchors: RemoteAnchor[];
  docs: Map<string, RemoteDoc>;        // by project-relative path ("chapters/intro.tex")
}

export type RemoteAction =
  | { kind: 'createThread'; localId: string; threadId: string; docId: string; version: number; offset: number; quote: string; body: string; replies: { replyId: string; body: string }[]; resolved: boolean }
  | { kind: 'postReply'; localId: string; threadId: string; replyId: string; body: string }
  | { kind: 'editMessage'; localId: string; threadId: string; messageId: string; body: string }
  | { kind: 'setResolved'; localId: string; threadId: string; docId: string; resolved: boolean }
  | { kind: 'deleteThread'; threadId: string; docId: string };

export interface SyncPlan {
  comments: DocComment[];               // the new local comments of the project
  actions: RemoteAction[];
  moved: Set<string>;                   // local ids whose anchor the sync changed
  sentTombstones: Set<string>;          // thread ids of tombstones handled (sent, or already gone on Overleaf)
  notes: string[];
}

export interface PlanInput {
  root: string;                                     // the Overleaf project folder
  local: StoreData;                                 // comments under root + tombstones
  remote: RemoteSnapshot;
  localText: (file: string) => string | undefined;  // current text of a local file (absolute path)
  newThreadId: () => string;
}

const rel = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

/** Fills in Overleaf message ids for a linked comment whose messages were posted but not recorded (e.g. a sync was cut short). */
export function adoptMessageIds(c: DocComment, t: RemoteThread) {
  const known = new Set([c.overleaf?.messageId, ...c.replies.map(r => r.messageId)].filter(Boolean));
  const free = t.messages.filter(m => !known.has(m.id));
  if (c.overleaf && !c.overleaf.messageId && t.messages[0] && free.includes(t.messages[0]) && t.messages[0].content === c.body) {
    c.overleaf.messageId = t.messages[0].id;
    free.splice(free.indexOf(t.messages[0]), 1);
  }
  for (const r of c.replies) {
    if (r.messageId) continue;
    const m = free.find(x => x.content === r.body && x.id !== t.messages[0]?.id);
    if (m) { r.messageId = m.id; free.splice(free.indexOf(m), 1); }
  }
}

export function planSync(input: PlanInput): SyncPlan {
  const { root, remote } = input;
  const plan: SyncPlan = { comments: [], actions: [], moved: new Set(), sentTombstones: new Set(), notes: [] };
  const local = input.local.comments.map(c => structuredClone(c));
  const tombstoned = new Set(input.local.deletedRemote.map(t => t.threadId));
  const anchorOf = new Map(remote.anchors.map(a => [a.threadId, a]));

  // 1. Local deletions of synced threads.
  for (const t of input.local.deletedRemote) {
    if (remote.threads[t.threadId] || anchorOf.has(t.threadId)) plan.actions.push({ kind: 'deleteThread', threadId: t.threadId, docId: t.docId });
    plan.sentTombstones.add(t.threadId);
  }

  const byThread = new Map(local.filter(c => c.overleaf).map(c => [c.overleaf!.threadId, c]));

  // 2. Overleaf threads (with an anchor) -> local.
  for (const a of remote.anchors) {
    const t = remote.threads[a.threadId];
    if (!t?.messages.length || tombstoned.has(a.threadId)) continue;
    const c = byThread.get(a.threadId);
    if (!c) {
      const created = fromRemote(a, t, root, input.localText);
      if (created) { local.push(created); plan.moved.add(created.id); }
      else plan.notes.push(`${a.path}: an Overleaf comment on “${short(a.quote)}” waits until the file exists locally.`);
      continue;
    }
    mergeThread(c, t, a, input, plan);
  }

  // 3. Linked locally but gone from Overleaf -> deleted there. An empty answer while several threads are linked looks
  //    like an access problem (restricted users get no comments), not like everything having been deleted: keep them.
  const linked = local.filter(c => c.overleaf).length;
  const suspicious = linked >= 2 && !Object.keys(remote.threads).length && !remote.anchors.length;
  if (suspicious) plan.notes.push('Overleaf returned no comments at all; synced comments are kept locally just in case.');
  for (const c of suspicious ? [] : [...local]) {
    if (!c.overleaf || remote.threads[c.overleaf.threadId] || anchorOf.has(c.overleaf.threadId)) continue;
    local.splice(local.indexOf(c), 1);
  }

  // 4. Local comments never synced -> created on Overleaf.
  for (const c of local) {
    if (c.overleaf) continue;
    const p = rel(root, c.file);
    const doc = remote.docs.get(p);
    if (!doc) { plan.notes.push(`${p}: not on Overleaf yet; the comment on “${short(c.snippet)}” will be uploaded once the file is.`); continue; }
    const text = input.localText(c.file);
    const near = text !== undefined ? offsetAt(text, c.start) : 0;
    const at = findNearest(doc.text, c.snippet, near);
    if (!c.snippet || at < 0) { plan.notes.push(`${p}: “${short(c.snippet)}” is not in Overleaf's copy yet (sync the files first); its comment will be uploaded later.`); continue; }
    const threadId = input.newThreadId();
    plan.actions.push({
      kind: 'createThread', localId: c.id, threadId, docId: doc.docId, version: doc.version, offset: at, quote: c.snippet,
      body: c.body, replies: c.replies.map(r => ({ replyId: r.id, body: r.body })), resolved: !!c.resolved,
    });
    c.overleaf = { threadId, docId: doc.docId, synced: { body: c.body, resolved: !!c.resolved } };
  }

  plan.comments = local;
  return plan;
}

function fromRemote(a: RemoteAnchor, t: RemoteThread, root: string, localText: PlanInput['localText']): DocComment | undefined {
  const file = path.join(root, ...a.path.split('/'));
  const text = localText(file);
  if (text === undefined) return undefined;
  const at = findNearest(text, a.quote, a.offset);
  const start = at >= 0 ? at : Math.min(a.offset, text.length);
  const [first, ...rest] = t.messages;
  return {
    id: a.threadId, file,
    start: positionAt(text, start), end: positionAt(text, at >= 0 ? at + a.quote.length : start),
    snippet: a.quote, author: userName(first.user), body: first.content, created: first.timestamp,
    ...(t.resolved ? { resolved: true } : {}),
    replies: rest.map(m => ({ id: m.id, messageId: m.id, author: userName(m.user), body: m.content, created: m.timestamp })),
    overleaf: { threadId: a.threadId, docId: a.docId, messageId: first.id, synced: { body: first.content, resolved: !!t.resolved } },
  };
}

function mergeThread(c: DocComment, t: RemoteThread, a: RemoteAnchor, input: PlanInput, plan: SyncPlan) {
  const link = c.overleaf!;
  link.docId = a.docId;
  adoptMessageIds(c, t);
  const [first, ...rest] = t.messages;

  // Body (the first message).
  link.messageId ??= first.id;
  c.author = userName(first.user);
  const remoteBody = first.content, localChanged = c.body !== link.synced.body;
  if (remoteBody !== link.synced.body || !localChanged) c.body = remoteBody;
  else plan.actions.push({ kind: 'editMessage', localId: c.id, threadId: link.threadId, messageId: first.id, body: c.body });
  link.synced.body = c.body;

  // Replies: Overleaf's list, plus local ones not sent yet.
  const byMsg = new Map(rest.map(m => [m.id, m]));
  const replies = [];
  for (const r of c.replies) {
    if (!r.messageId) { replies.push(r); plan.actions.push({ kind: 'postReply', localId: c.id, threadId: link.threadId, replyId: r.id, body: r.body }); continue; }
    const m = byMsg.get(r.messageId);
    if (!m) continue;                                   // deleted on Overleaf
    replies.push({ ...r, body: m.content, author: userName(m.user) });
    byMsg.delete(r.messageId);
  }
  for (const m of byMsg.values()) replies.push({ id: m.id, messageId: m.id, author: userName(m.user), body: m.content, created: m.timestamp });
  c.replies = replies.sort((x, y) => x.created - y.created);

  // Resolved.
  const remoteResolved = !!t.resolved, localResolved = !!c.resolved;
  if (remoteResolved !== link.synced.resolved || localResolved === link.synced.resolved) {
    if (remoteResolved) c.resolved = true; else delete c.resolved;
  } else plan.actions.push({ kind: 'setResolved', localId: c.id, threadId: link.threadId, docId: a.docId, resolved: localResolved });
  link.synced.resolved = !!c.resolved;

  // Position: follow Overleaf's anchor when its text is found locally.
  const text = input.localText(c.file);
  if (text !== undefined && a.quote) {
    const at = findNearest(text, a.quote, a.offset);
    const s = offsetAt(text, c.start), e = offsetAt(text, c.end);
    if (at >= 0 && (at !== s || at + a.quote.length !== e)) {
      c.start = positionAt(text, at);
      c.end = positionAt(text, at + a.quote.length);
      c.snippet = a.quote;
      plan.moved.add(c.id);
    }
  }
}

function short(s: string) { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 40 ? t.slice(0, 39) + '…' : t; }

export type { RemoteTombstone };
