// Pure helpers for review comments: keeping anchors in place through text edits, finding a moved
// passage again, and the on-disk format. No vscode imports, so this is unit-tested directly.
import * as path from 'path';

export interface Pos { line: number; character: number }
export interface Change { range: { start: Pos; end: Pos }; text: string }
export interface CommentReply {
  id: string; author: string; body: string; created: number;
  messageId?: string;    // the Overleaf chat message this reply is synced with
}
/** Link between a LiveTex comment and an Overleaf review thread, with the state both sides agreed on last time. */
export interface OverleafLink {
  threadId: string;
  docId: string;
  messageId?: string;    // the thread's first message (the comment body)
  synced: { body: string; resolved: boolean };
}
/** A synced thread deleted locally, to be deleted on Overleaf at the next sync. */
export interface RemoteTombstone { threadId: string; docId: string }
export interface StoreData { comments: DocComment[]; deletedRemote: RemoteTombstone[] }
export interface DocComment {
  id: string;
  file: string;          // absolute path in memory, folder-relative (forward slashes) on disk
  start: Pos;
  end: Pos;
  snippet: string;       // the text the comment was made on, used to find it again after outside edits
  author: string;
  body: string;
  created: number;
  resolved?: boolean;
  replies: CommentReply[];
  overleaf?: OverleafLink;
}

export const cmp = (a: Pos, b: Pos) => a.line - b.line || a.character - b.character;

/** Moves `p` through one edit. Positions refer to the text before the edit. */
export function shiftPos(p: Pos, ch: Change): Pos {
  const { start, end } = ch.range;
  if (cmp(p, start) <= 0) return p;
  if (cmp(p, end) < 0) return { line: start.line, character: start.character };  // inside deleted text
  const lines = ch.text.split('\n');
  const added = lines.length - 1;
  const lastLen = lines[added].length;
  const line = p.line - (end.line - start.line) + added;
  const character = p.line === end.line
    ? (added ? lastLen : start.character + lastLen) + (p.character - end.character)
    : p.character;
  return { line, character };
}

/**
 * Applies one batch of edits (as VS Code reports them: each relative to the text before the batch, sorted from the
 * end of the document backwards) to an anchor. Returns whether it moved.
 */
export function applyChanges(c: { start: Pos; end: Pos }, changes: readonly Change[]): boolean {
  let moved = false;
  for (const ch of changes) {
    const s = shiftPos(c.start, ch), e = shiftPos(c.end, ch);
    if (cmp(s, c.start) || cmp(e, c.end)) moved = true;
    c.start = s; c.end = e;
  }
  return moved;
}

/** Offset of the occurrence of `snippet` in `text` closest to `near`, or -1. */
export function findNearest(text: string, snippet: string, near: number): number {
  if (!snippet) return -1;
  let best = -1;
  for (let i = text.indexOf(snippet); i >= 0; i = text.indexOf(snippet, i + 1))
    if (best < 0 || Math.abs(i - near) < Math.abs(best - near)) best = i;
  return best;
}

export function offsetAt(text: string, p: Pos): number {
  let off = 0;
  for (let l = 0; l < p.line; l++) {
    const nl = text.indexOf('\n', off);
    if (nl < 0) return text.length;
    off = nl + 1;
  }
  const eol = text.indexOf('\n', off);
  return Math.min(off + p.character, eol < 0 ? text.length : eol);
}

export function positionAt(text: string, offset: number): Pos {
  const before = text.slice(0, Math.max(0, Math.min(offset, text.length)));
  const line = before.split('\n').length - 1;
  return { line, character: before.length - (before.lastIndexOf('\n') + 1) };
}

/**
 * If the anchored text no longer reads `snippet` (the file changed outside the editor), moves the anchor to the
 * nearest place where it does. Returns whether it moved.
 */
export function reanchor(c: DocComment, text: string): boolean {
  if (!c.snippet) return false;
  const s = offsetAt(text, c.start), e = offsetAt(text, c.end);
  if (text.slice(s, e) === c.snippet) return false;
  const at = findNearest(text, c.snippet, s);
  if (at < 0) return false;
  c.start = positionAt(text, at);
  c.end = positionAt(text, at + c.snippet.length);
  return true;
}

// ---------- file format: { version: 1, comments: [...] } ----------

export const STORE_DIR = '.livetex';
export const STORE_FILE = 'comments.json';

const str = (v: unknown) => typeof v === 'string' ? v : undefined;

export function parseStore(json: string, folder: string): StoreData {
  const raw = JSON.parse(json);
  const comments: DocComment[] = [];
  for (const c of Array.isArray(raw?.comments) ? raw.comments : []) {
    if (!c || typeof c.id !== 'string' || typeof c.file !== 'string' || !isPos(c.start) || !isPos(c.end)) continue;
    const ol = c.overleaf;
    comments.push({
      id: c.id, file: path.resolve(folder, c.file), start: pos(c.start), end: pos(c.end),
      snippet: String(c.snippet ?? ''), author: String(c.author ?? ''), body: String(c.body ?? ''),
      created: Number(c.created) || 0, ...(c.resolved ? { resolved: true } : {}),
      replies: Array.isArray(c.replies) ? c.replies.filter((r: any) => r && typeof r.id === 'string').map((r: any) => ({
        id: r.id, author: String(r.author ?? ''), body: String(r.body ?? ''), created: Number(r.created) || 0,
        ...(str(r.messageId) ? { messageId: r.messageId } : {}),
      })) : [],
      ...(ol && str(ol.threadId) && str(ol.docId) ? { overleaf: {
        threadId: ol.threadId, docId: ol.docId, ...(str(ol.messageId) ? { messageId: ol.messageId } : {}),
        synced: { body: String(ol.synced?.body ?? ''), resolved: !!ol.synced?.resolved },
      } } : {}),
    });
  }
  const deletedRemote = (Array.isArray(raw?.deletedRemote) ? raw.deletedRemote : [])
    .filter((t: any) => t && str(t.threadId) && str(t.docId)).map((t: any) => ({ threadId: t.threadId, docId: t.docId }));
  return { comments, deletedRemote };
}

export function serializeStore(data: StoreData, folder: string): string {
  const comments = data.comments.map(c => ({ ...c, file: path.relative(folder, c.file).split(path.sep).join('/') }));
  return JSON.stringify({ version: 1, comments, ...(data.deletedRemote.length ? { deletedRemote: data.deletedRemote } : {}) }, null, 2) + '\n';
}

function isPos(p: any): boolean { return p && Number.isInteger(p.line) && Number.isInteger(p.character) && p.line >= 0 && p.character >= 0; }
function pos(p: any): Pos { return { line: p.line, character: p.character }; }
