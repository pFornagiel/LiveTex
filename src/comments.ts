// Review comments anchored to ranges of .tex sources. One JSON file per workspace folder
// (`.livetex/comments.json`) holds every comment of that folder. The editor annotations (commentsInline.ts) and the
// PDF preview's review rail both read and write through CommentStore. Anchor maths and the file format live in
// commentAnchors.ts.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import { applyChanges, DocComment, parseStore, reanchor, RemoteTombstone, serializeStore, StoreData, STORE_DIR, STORE_FILE } from './commentAnchors';

export type { DocComment } from './commentAnchors';

const newId = () => crypto.randomBytes(6).toString('hex');

export function toRange(c: DocComment) { return new vscode.Range(c.start.line, c.start.character, c.end.line, c.end.character); }

export function storePath(folder: string) { return path.join(folder, STORE_DIR, STORE_FILE); }

export class CommentStore implements vscode.Disposable {
  private readonly byFolder = new Map<string, DocComment[]>();
  private readonly tombs = new Map<string, RemoteTombstone[]>();   // per folder: synced threads deleted locally
  private readonly dirty = new Set<string>();
  private saveTimer: NodeJS.Timeout | undefined;
  private firePending = false;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  /** Fired (coalesced, after the current call stack) whenever comments are added, edited or moved. */
  readonly onDidChange = this._onDidChange.event;
  private readonly _onDidEdit = new vscode.EventEmitter<string>();
  /** The user added, edited, replied to, resolved or deleted a comment (not fired for anchors moving). Gives the file. */
  readonly onDidEdit = this._onDidEdit.event;
  private readonly subs: vscode.Disposable[] = [];
  private author?: string;

  constructor(private readonly log: (s: string) => void) {
    // Files changed on disk while not open in an editor (git pull, Overleaf sync): re-find their passages from disk.
    // Open documents are covered by the change events of their reload.
    // Creates count too: many tools (git, sed -i, some editors) write a new file and rename it over the old one.
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tex,ltx,latex,sty,cls,bib}', false, false, true);
    this.subs.push(
      vscode.workspace.onDidChangeTextDocument(e => this.track(e)),
      vscode.workspace.onDidOpenTextDocument(d => this.reanchorDoc(d)),
      watcher, watcher.onDidChange(uri => this.reanchorFromDisk(uri.fsPath)), watcher.onDidCreate(uri => this.reanchorFromDisk(uri.fsPath)),
    );
    for (const f of vscode.workspace.workspaceFolders ?? []) this.load(f.uri.fsPath);
    for (const d of vscode.workspace.textDocuments) this.reanchorDoc(d);
  }

  private folderOf(file: string): string {
    return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath ?? path.dirname(file);
  }

  private load(folder: string): DocComment[] {
    let list = this.byFolder.get(folder);
    if (list) return list;
    let data: StoreData = { comments: [], deletedRemote: [] };
    try { data = parseStore(fs.readFileSync(storePath(folder), 'utf8'), folder); }
    catch (e: any) { if (e?.code !== 'ENOENT') this.log(`[comments] could not read ${storePath(folder)}: ${e}`); }
    this.byFolder.set(folder, data.comments);
    this.tombs.set(folder, data.deletedRemote);
    return data.comments;
  }

  private changed(folder: string) {
    this.dirty.add(folder);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 400);
    // Deferred, so a caller can finish wiring up a new comment before the UIs re-render.
    if (this.firePending) return;
    this.firePending = true;
    queueMicrotask(() => { this.firePending = false; this._onDidChange.fire(); });
  }

  flush() {
    for (const folder of this.dirty) {
      const list = this.byFolder.get(folder) ?? [];
      const file = storePath(folder);
      try {
        const deletedRemote = this.tombs.get(folder) ?? [];
        if (!list.length && !deletedRemote.length && !fs.existsSync(file)) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, serializeStore({ comments: list, deletedRemote }, folder));
      } catch (e) { this.log(`[comments] could not write ${file}: ${e}`); }
    }
    this.dirty.clear();
  }

  /** Comment author: git's user.name for the folder, else the OS user name. */
  me(folder: string): string {
    if (this.author) return this.author;
    try { this.author = execFileSync('git', ['config', 'user.name'], { cwd: folder, encoding: 'utf8', timeout: 2000 }).trim(); } catch { /* no git */ }
    return (this.author ||= os.userInfo().username);
  }

  all(): DocComment[] { return [...this.byFolder.values()].flat(); }
  forFile(file: string): DocComment[] { return this.load(this.folderOf(file)).filter(c => c.file === file); }
  get(id: string): DocComment | undefined { return this.all().find(c => c.id === id); }

  add(doc: vscode.TextDocument, range: vscode.Range, body: string): DocComment {
    const folder = this.folderOf(doc.uri.fsPath);
    const c: DocComment = {
      id: newId(), file: doc.uri.fsPath,
      start: { line: range.start.line, character: range.start.character },
      end: { line: range.end.line, character: range.end.character },
      snippet: doc.getText(range).slice(0, 400),
      author: this.me(folder), body, created: Date.now(), replies: [],
    };
    this.load(folder).push(c);
    this.changed(folder);
    this._onDidEdit.fire(c.file);
    return c;
  }

  private mutate(id: string, fn: (c: DocComment, list: DocComment[]) => void) {
    for (const [folder, list] of this.byFolder) {
      const c = list.find(x => x.id === id);
      if (c) { fn(c, list); this.changed(folder); this._onDidEdit.fire(c.file); return; }
    }
  }

  reply(id: string, body: string) {
    this.mutate(id, c => c.replies.push({ id: newId(), author: this.me(this.folderOf(c.file)), body, created: Date.now() }));
  }
  edit(id: string, body: string) { this.mutate(id, c => { c.body = body; }); }
  setResolved(id: string, resolved: boolean) { this.mutate(id, c => { if (resolved) c.resolved = true; else delete c.resolved; }); }
  remove(id: string) {
    this.mutate(id, (c, list) => {
      list.splice(list.indexOf(c), 1);
      // A thread that exists on Overleaf is deleted there at the next comment sync.
      if (c.overleaf) {
        const folder = this.folderOf(c.file);
        (this.tombs.get(folder) ?? this.tombs.set(folder, []).get(folder)!).push({ threadId: c.overleaf.threadId, docId: c.overleaf.docId });
      }
    });
  }

  // ---------- Overleaf comment sync ----------

  private under(root: string, file: string) { const rel = path.relative(root, file); return !rel.startsWith('..') && !path.isAbsolute(rel); }

  /** Copies of the comments under `root` (an Overleaf project folder) and the remote deletions it still owes. */
  snapshotFor(root: string): StoreData {
    for (const f of vscode.workspace.workspaceFolders ?? []) this.load(f.uri.fsPath);
    const comments = this.all().filter(c => this.under(root, c.file)).map(c => structuredClone(c));
    const deletedRemote = [...this.tombs.entries()].filter(([f]) => this.under(root, f) || this.under(f, root)).flatMap(([, t]) => t.map(x => ({ ...x })));
    return { comments, deletedRemote };
  }

  /**
   * Stores the result of a sync that started from `base`. Changes the user made meanwhile win: comments added during
   * the sync are kept, comments deleted during it stay deleted, and anchors keep their live position unless the sync
   * itself moved them (`moved`).
   */
  applyFor(root: string, base: StoreData, next: DocComment[], moved: ReadonlySet<string>, sentTombstones: ReadonlySet<string>) {
    const baseIds = new Set(base.comments.map(c => c.id));
    const current = new Map(this.all().filter(c => this.under(root, c.file)).map(c => [c.id, c]));
    const result: DocComment[] = [];
    for (const n of next) {
      const cur = current.get(n.id);
      if (baseIds.has(n.id) && !cur) continue;                       // deleted while syncing
      if (cur && !moved.has(n.id)) { n.start = cur.start; n.end = cur.end; n.snippet = cur.snippet; }
      result.push(n);
    }
    const nextIds = new Set(next.map(c => c.id));
    for (const c of current.values()) if (!baseIds.has(c.id) && !nextIds.has(c.id)) result.push(c);   // added while syncing
    const touched = new Set<string>();
    for (const [folder, list] of this.byFolder) {
      const keep = list.filter(c => !this.under(root, c.file));
      if (keep.length !== list.length) { this.byFolder.set(folder, keep); touched.add(folder); }
    }
    for (const c of result) { const folder = this.folderOf(c.file); this.load(folder).push(c); touched.add(folder); }
    for (const [folder, t] of this.tombs) {
      const left = t.filter(x => !sentTombstones.has(x.threadId));
      if (left.length !== t.length) { this.tombs.set(folder, left); touched.add(folder); }
    }
    for (const folder of touched) this.changed(folder);
  }

  /** Keeps anchors on their text while the user types. */
  private track(e: vscode.TextDocumentChangeEvent) {
    if (e.document.uri.scheme !== 'file' || !e.contentChanges.length) return;
    const folder = this.folderOf(e.document.uri.fsPath);
    const list = this.byFolder.get(folder)?.filter(c => c.file === e.document.uri.fsPath);
    if (!list?.length) return;
    // A change that replaced the whole document (some reloads from disk do this) carries no positional information:
    // find each passage again instead of collapsing every anchor to the top.
    const whole = e.contentChanges.length === 1 && e.contentChanges[0].text.length === e.document.getText().length
      && e.contentChanges[0].range.start.line === 0 && e.contentChanges[0].range.start.character === 0
      && e.contentChanges[0].rangeLength > 0 && e.contentChanges[0].text.length > 0;
    let moved = false;
    if (whole) { const text = e.document.getText(); for (const c of list) moved = reanchor(c, text) || moved; }
    else for (const c of list) moved = applyChanges(c, e.contentChanges) || moved;
    if (moved) this.changed(folder);
  }

  /** After edits made outside the editor (git pull, Overleaf sync), finds each quoted passage again near its old place. */
  private reanchorDoc(doc: vscode.TextDocument) {
    if (doc.uri.scheme !== 'file') return;
    const list = this.forFile(doc.uri.fsPath);
    if (!list.length) return;
    const text = doc.getText();
    let moved = false;
    for (const c of list) moved = reanchor(c, text) || moved;
    if (moved) this.changed(this.folderOf(doc.uri.fsPath));
  }

  private reanchorFromDisk(file: string) {
    if (vscode.workspace.textDocuments.some(d => d.uri.scheme === 'file' && d.uri.fsPath === file)) return;
    const list = this.forFile(file);
    if (!list.length) return;
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    let moved = false;
    for (const c of list) moved = reanchor(c, text) || moved;
    if (moved) this.changed(this.folderOf(file));
  }

  dispose() {
    clearTimeout(this.saveTimer);
    this.flush();
    this._onDidChange.dispose();
    this._onDidEdit.dispose();
    for (const s of this.subs) s.dispose();
  }
}

export function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}
