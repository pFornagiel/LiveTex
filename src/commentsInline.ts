// Review comments in the editor: the commented text is tinted, the line ends with a ghost-text chip, hovering shows
// the thread with Reply / Resolve / Edit / Delete links, and a "LaTeX Comments" view in the Explorer lists every
// comment of the workspace.
import * as vscode from 'vscode';
import * as path from 'path';
import { ago, CommentStore, DocComment, toRange } from './comments';

const esc = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, m => '\\' + m);
const cmd = (name: string, ...args: unknown[]) => `command:${name}?${encodeURIComponent(JSON.stringify(args))}`;

export class InlineComments implements vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private readonly open = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(255, 196, 0, 0.16)',
    borderColor: 'rgba(230, 160, 0, 0.75)',
    borderStyle: 'none none solid none',
    borderWidth: '0 0 2px 0',
    overviewRulerColor: 'rgba(230, 160, 0, 0.9)',
    overviewRulerLane: vscode.OverviewRulerLane.Center,
  });
  private readonly resolved = vscode.window.createTextEditorDecorationType({
    borderColor: 'rgba(128, 128, 128, 0.5)',
    borderStyle: 'none none dotted none',
    borderWidth: '0 0 1px 0',
  });
  private readonly chip = vscode.window.createTextEditorDecorationType({
    after: { margin: '0 0 0 2.5em', color: new vscode.ThemeColor('editorCodeLens.foreground'), fontStyle: 'italic' },
  });
  private readonly gutter: vscode.TextEditorDecorationType;
  private readonly tree: CommentTree;

  constructor(ctx: vscode.ExtensionContext, private readonly store: CommentStore) {
    this.tree = new CommentTree(store);
    this.gutter = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(ctx.extensionUri, 'media', 'comment-gutter.svg'),
      gutterIconSize: '80%',
    });
    const view = vscode.window.createTreeView('livetex.comments', { treeDataProvider: this.tree, showCollapseAll: true });
    this.subs.push(
      this.open, this.resolved, this.chip, this.gutter, view,
      store.onDidChange(() => { this.paintAll(); this.tree.refresh(); view.badge = this.badge(); }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.paintAll()),
      vscode.languages.registerHoverProvider([{ language: 'latex' }, { language: 'tex' }], { provideHover: (d, p) => this.hover(d, p) }),
      vscode.commands.registerCommand('livetex.comments.reply', async (id: string) => {
        const c = store.get(id);
        const body = c && await vscode.window.showInputBox({ title: `Reply to ${c.author}`, prompt: c.body.slice(0, 120), placeHolder: 'Your reply' });
        if (body?.trim()) store.reply(id, body);
      }),
      vscode.commands.registerCommand('livetex.comments.edit', async (id: string) => {
        const c = store.get(id);
        const body = c && await vscode.window.showInputBox({ title: 'Edit comment', value: c.body });
        if (body?.trim()) store.edit(id, body);
      }),
      vscode.commands.registerCommand('livetex.comments.resolve', (id: string | CommentItem) => store.setResolved(idOf(id), true)),
      vscode.commands.registerCommand('livetex.comments.reopen', (id: string | CommentItem) => store.setResolved(idOf(id), false)),
      vscode.commands.registerCommand('livetex.comments.delete', async (id: string | CommentItem) => {
        const ok = await vscode.window.showWarningMessage('Delete this comment thread?', 'Delete');
        if (ok) store.remove(idOf(id));
      }),
    );
    view.badge = this.badge();
    this.paintAll();
  }

  private badge(): vscode.ViewBadge | undefined {
    const n = this.store.all().filter(c => !c.resolved).length;
    return n ? { value: n, tooltip: `${n} open comment${n > 1 ? 's' : ''}` } : undefined;
  }

  private paintAll() { for (const e of vscode.window.visibleTextEditors) this.paint(e); }

  private paint(e: vscode.TextEditor) {
    if (e.document.uri.scheme !== 'file') return;
    const list = this.store.forFile(e.document.uri.fsPath);
    const open = list.filter(c => !c.resolved);
    e.setDecorations(this.open, open.map(c => ({ range: toRange(c) })));
    e.setDecorations(this.resolved, list.filter(c => c.resolved).map(c => ({ range: toRange(c) })));
    e.setDecorations(this.gutter, open.map(c => new vscode.Range(c.start.line, 0, c.start.line, 0)));
    // One chip per line, at its end. The count comes first so it survives when a split view cuts the chip off:
    // "💬 3 · author: first words…"
    const byLine = new Map<number, DocComment[]>();
    for (const c of open) (byLine.get(c.end.line) ?? byLine.set(c.end.line, []).get(c.end.line)!).push(c);
    e.setDecorations(this.chip, [...byLine].map(([line, cs]) => {
      const c = cs[0];
      const n = cs.reduce((a, x) => a + 1 + x.replies.length, 0);
      const body = c.body.replace(/\s+/g, ' ');
      const text = `💬 ${n} · ${c.author}: ${body.length > 48 ? body.slice(0, 47) + '…' : body}`;
      const end = e.document.lineAt(Math.min(line, e.document.lineCount - 1)).range.end;
      return { range: new vscode.Range(end, end), renderOptions: { after: { contentText: text } } };
    }));
  }

  private hover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const hits = this.store.forFile(doc.uri.fsPath).filter(c => {
      const r = toRange(c);
      return r.contains(pos) || (pos.line === c.end.line && pos.character >= doc.lineAt(pos.line).range.end.character);
    });
    if (!hits.length) return undefined;
    // Comment text may come from someone else's comments.json, so it is rendered untrusted (no command links);
    // only our own action row is trusted, and only for these commands.
    const parts: vscode.MarkdownString[] = [];
    for (const c of hits) {
      const thread = new vscode.MarkdownString(undefined, true);
      thread.appendMarkdown(`$(comment) **${esc(c.author)}** · ${ago(c.created)}${c.resolved ? ' · _resolved_' : ''}\n\n`);
      thread.appendMarkdown(c.body + '\n\n');
      for (const r of c.replies) thread.appendMarkdown(`$(reply) **${esc(r.author)}** · ${ago(r.created)}  \n${r.body}\n\n`);
      const actions = new vscode.MarkdownString(undefined, true);
      actions.isTrusted = { enabledCommands: ['livetex.comments.reply', 'livetex.comments.resolve', 'livetex.comments.reopen', 'livetex.comments.delete', 'livetex.comments.edit'] };
      const links = c.resolved
        ? [`[$(issue-reopened) Reopen](${cmd('livetex.comments.reopen', c.id)})`]
        : [`[$(reply) Reply](${cmd('livetex.comments.reply', c.id)})`, `[$(check) Resolve](${cmd('livetex.comments.resolve', c.id)})`, `[$(edit) Edit](${cmd('livetex.comments.edit', c.id)})`];
      links.push(`[$(trash) Delete](${cmd('livetex.comments.delete', c.id)})`);
      actions.appendMarkdown(links.join(' &nbsp; '));
      parts.push(thread, actions);
    }
    return new vscode.Hover(parts, toRange(hits[0]));
  }

  dispose() { for (const s of this.subs) s.dispose(); }
}

const idOf = (x: string | CommentItem) => typeof x === 'string' ? x : x.comment.id;

class CommentItem extends vscode.TreeItem {
  constructor(readonly comment: DocComment) {
    super(comment.body.replace(/\s+/g, ' '), vscode.TreeItemCollapsibleState.None);
    this.description = `${comment.author} · L${comment.start.line + 1}${comment.replies.length ? ` · ${comment.replies.length} repl${comment.replies.length > 1 ? 'ies' : 'y'}` : ''}`;
    this.tooltip = new vscode.MarkdownString(`**${comment.author}** · ${ago(comment.created)}\n\n${comment.body}\n\n> ${comment.snippet.replace(/\n/g, ' ')}`);
    this.iconPath = new vscode.ThemeIcon(comment.resolved ? 'pass' : 'comment', comment.resolved ? new vscode.ThemeColor('disabledForeground') : new vscode.ThemeColor('editorWarning.foreground'));
    this.contextValue = comment.resolved ? 'resolved' : 'open';
    this.command = { command: 'livetex.comments.reveal', title: 'Show', arguments: [comment.id] };
  }
}

class FileItem extends vscode.TreeItem {
  constructor(readonly file: string, readonly comments: DocComment[]) {
    super(vscode.Uri.file(file), vscode.TreeItemCollapsibleState.Expanded);
    this.description = path.dirname(vscode.workspace.asRelativePath(file)).replace(/^\.$/, '');
  }
}

class CommentTree implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  constructor(private readonly store: CommentStore) {}
  refresh() { this._onDidChange.fire(); }
  getTreeItem(e: vscode.TreeItem) { return e; }
  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e instanceof FileItem) {
      return [...e.comments].sort((a, b) => Number(!!a.resolved) - Number(!!b.resolved) || a.start.line - b.start.line).map(c => new CommentItem(c));
    }
    if (e) return [];
    const byFile = new Map<string, DocComment[]>();
    for (const c of this.store.all()) (byFile.get(c.file) ?? byFile.set(c.file, []).get(c.file)!).push(c);
    return [...byFile].sort(([a], [b]) => a.localeCompare(b)).map(([f, cs]) => new FileItem(f, cs));
  }
}
