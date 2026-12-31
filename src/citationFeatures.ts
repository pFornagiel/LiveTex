import * as vscode from 'vscode';
import { CITATION_FILE, KeyRef, ReadFile, editedDefinition, isValidKey, parseKeys, projectFiles } from './citations';
import { scholarLinks } from './scholar';
import { DOCCLASS, findRoot, openDocument, textOf } from './root';

const SELECTOR: vscode.DocumentSelector = [
  { scheme: 'file', language: 'latex' },
  { scheme: 'file', language: 'tex' },
  { scheme: 'file', language: 'bibtex' },
  { scheme: 'file', pattern: '**/*.{tex,ltx,latex,bib}' },
];
const BIB_SELECTOR: vscode.DocumentSelector = [{ scheme: 'file', language: 'bibtex' }, { scheme: 'file', pattern: '**/*.bib' }];
const EXCLUDE = '**/{node_modules,.git}/**';
const SYNC_DELAY_MS = 300;

const refsIn = (d: vscode.TextDocument) => parseKeys(d.fileName, d.getText());
const rangeOf = (d: vscode.TextDocument, r: KeyRef) => new vscode.Range(d.positionAt(r.start), d.positionAt(r.end));

function refAt(d: vscode.TextDocument, pos: vscode.Position): KeyRef | undefined {
  const at = d.offsetAt(pos);
  return refsIn(d).find(r => r.key && r.start <= at && at <= r.end);
}

function cachedReader(): ReadFile {
  const cache = new Map<string, string | undefined>();
  return file => {
    if (!cache.has(file)) cache.set(file, textOf(vscode.Uri.file(file)));
    return cache.get(file);
  };
}

/** The files of every document in the workspace that uses `file`. */
async function relatedFiles(file: string, read: ReadFile): Promise<Set<string>> {
  const found = await vscode.workspace.findFiles('**/*.{tex,ltx,latex}', EXCLUDE);
  const open = vscode.workspace.textDocuments.filter(d => d.uri.scheme === 'file' && /\.(tex|ltx|latex)$/i.test(d.fileName));
  const candidates = new Set([...found, ...open.map(d => d.uri)].map(u => u.fsPath));
  const files = new Set([file]);
  const addProject = (root: string) => {
    const project = projectFiles(root, read);
    if (project.has(file)) for (const f of project) files.add(f);
    return project;
  };
  for (const c of candidates) if (DOCCLASS.test(read(c) ?? '')) addProject(c);
  // A `% !TEX root` comment or the rootFile setting also ties a file to a document that never names it literally.
  if (!/\.bib$/i.test(file)) for (const f of addProject((await findRoot(vscode.Uri.file(file))).fsPath)) files.add(f);
  return files;
}

const has = (file: string, read: ReadFile, test: (r: KeyRef) => boolean) => parseKeys(file, read(file) ?? '').some(test);

/** Files in which `key`, as seen from `file`, may occur, including other documents sharing its bibliography. */
async function filesForKey(file: string, key: string, read: ReadFile): Promise<Set<string>> {
  const files = await relatedFiles(file, read);
  for (const f of [...files]) {
    if (f !== file && has(f, read, r => r.def && r.key === key)) for (const g of await relatedFiles(f, read)) files.add(g);
  }
  return files;
}

async function locate(files: Iterable<string>, read: ReadFile, test: (r: KeyRef) => boolean) {
  const out: { doc: vscode.TextDocument; ref: KeyRef }[] = [];
  for (const f of files) {
    if (!has(f, read, test)) continue;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(f)); // its offsets can differ from the raw file's (BOM)
    for (const ref of refsIn(doc)) if (test(ref)) out.push({ doc, ref });
  }
  return out;
}

const provider: vscode.DefinitionProvider & vscode.ReferenceProvider & vscode.RenameProvider = {
  async provideDefinition(doc, pos) {
    const ref = refAt(doc, pos);
    if (!ref) return undefined;
    const read = cachedReader();
    const isDef = (r: KeyRef) => r.def && r.key === ref.key;
    let defs = await locate(await relatedFiles(doc.uri.fsPath, read), read, isDef);
    if (!defs.length) { // e.g. a bibliography named through a macro
      const bibs = await vscode.workspace.findFiles('**/*.bib', EXCLUDE);
      defs = await locate(bibs.map(u => u.fsPath), read, isDef);
    }
    return defs.map(({ doc: d, ref: r }): vscode.LocationLink => ({
      originSelectionRange: rangeOf(doc, ref),
      targetUri: d.uri,
      targetRange: d.lineAt(d.positionAt(r.start)).range,
      targetSelectionRange: rangeOf(d, r),
    }));
  },

  async provideReferences(doc, pos, context) {
    const ref = refAt(doc, pos);
    if (!ref) return undefined;
    const read = cachedReader();
    const files = await filesForKey(doc.uri.fsPath, ref.key, read);
    const refs = await locate(files, read, r => r.key === ref.key && (!r.def || context.includeDeclaration));
    return refs.map(({ doc: d, ref: r }) => new vscode.Location(d.uri, rangeOf(d, r)));
  },

  prepareRename(doc, pos) {
    const ref = refAt(doc, pos);
    if (!ref) throw new Error('There is no citation key here.');
    return { range: rangeOf(doc, ref), placeholder: ref.key };
  },

  async provideRenameEdits(doc, pos, newKey) {
    const ref = refAt(doc, pos);
    if (!ref) return undefined;
    newKey = newKey.trim();
    if (!isValidKey(newKey)) throw new Error(`"${newKey}" is not a valid citation key.`);
    const edit = new vscode.WorkspaceEdit();
    if (newKey === ref.key) return edit;
    const read = cachedReader();
    const files = await filesForKey(doc.uri.fsPath, ref.key, read);
    if ([...files].some(f => has(f, read, r => r.def && r.key === newKey))) throw new Error(`The citation key "${newKey}" already exists.`);
    for (const { doc: d, ref: r } of await locate(files, read, r => r.key === ref.key)) edit.replace(d.uri, rangeOf(d, r), newKey);
    return edit;
  },
};

const scholarProvider: vscode.DocumentLinkProvider = {
  provideDocumentLinks: doc => scholarLinks(doc.getText()).map(l => {
    const link = new vscode.DocumentLink(new vscode.Range(doc.positionAt(l.start), doc.positionAt(l.end)), vscode.Uri.parse(l.url));
    link.tooltip = 'Find on Google Scholar';
    return link;
  }),
};

interface PendingRename { file: string; index: number; from: string; to: string; refused?: string }

/** Follows edits to the key of a bibliography entry and updates its citations once the typing pauses. */
class KeySync implements vscode.Disposable {
  private readonly defs = new Map<string, KeyRef[]>();
  /** Files changed on behalf of an unsaved bibliography, with the version we left them in: saved along with it. */
  private readonly touched = new Map<string, Map<string, number>>();
  private pending?: PendingRename;
  private timer?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();
  private readonly subs: vscode.Disposable[];

  constructor(private readonly log: vscode.OutputChannel, private readonly onRenamed: (file: string) => void) {
    const track = (d: vscode.TextDocument) => { if (this.follows(d)) this.defs.set(d.uri.fsPath, definitions(d)); };
    vscode.workspace.textDocuments.forEach(track);
    this.subs = [
      vscode.workspace.onDidOpenTextDocument(track),
      vscode.workspace.onDidCloseTextDocument(d => {
        if (!this.follows(d)) return;
        this.checkReverted(d.uri.fsPath, this.defs.get(d.uri.fsPath));
        this.defs.delete(d.uri.fsPath);
      }),
      vscode.workspace.onDidChangeTextDocument(e => this.onChange(e)),
      vscode.workspace.onDidSaveTextDocument(d => {
        if (!this.follows(d)) return;
        if (this.pending?.file === d.uri.fsPath) this.flush(false, true);
        this.enqueue(() => this.saveTouched(d.uri.fsPath));
      }),
    ];
  }

  private follows(d: vscode.TextDocument) { return d.uri.scheme === 'file' && CITATION_FILE.test(d.fileName); }

  private onChange(e: vscode.TextDocumentChangeEvent) {
    const d = e.document, file = d.uri.fsPath;
    if (!e.contentChanges.length || !this.follows(d)) return;
    const before = this.defs.get(file), after = definitions(d);
    this.defs.set(file, after);
    const enabled = vscode.workspace.getConfiguration('livetex').get('syncCitationKeys', true);
    const index = before && enabled ? editedDefinition(before, after, e.contentChanges) : -1;
    if (this.pending && (this.pending.file !== file || this.pending.index !== index)) {
      if (this.pending.file !== file && index < 0) return; // unrelated typing elsewhere
      this.flush();
    }
    if (index < 0) { this.checkReverted(file, before); return; }
    const to = after[index].key;
    if (this.pending) this.pending.to = to;
    else if (before![index].key) this.pending = { file, index, from: before![index].key, to };
    else return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(true), SYNC_DELAY_MS);
  }

  /** Discarding unsaved changes to a bibliography also takes back the renames made since it was saved. */
  private checkReverted(file: string, before?: KeyRef[]) {
    if (!before || !this.touched.has(file)) return;
    setTimeout(() => this.enqueue(async () => {
      if (openDocument(file)?.isDirty || !this.touched.has(file)) return; // an ordinary edit
      const now = parseKeys(file, textOf(vscode.Uri.file(file)) ?? '').filter(r => r.def);
      if (now.length === before.length) {
        for (const [index, { key: to }] of now.entries()) {
          const from = before[index].key;
          if (from && to && from !== to) await this.rename({ file, index, from, to });
        }
      }
      await this.saveTouched(file);
    }), 100); // the document is only marked clean after its change event
  }

  /** Apply the pending rename. With `keep`, one that cannot be applied yet (half-typed key) waits for more typing. */
  private flush(keep = false, saved = false) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const p = this.pending;
    if (!p || (keep && !p.to)) return;
    this.pending = undefined;
    if (!p.to || p.from === p.to || p.to === p.refused) return;
    // A clean document was reloaded from disk (git, a script): not a rename, unless it reverts one we followed.
    // Checked here because `isDirty` is still false in the event for the first keystroke.
    if (!saved && !this.touched.has(p.file) && !openDocument(p.file)?.isDirty) return;
    this.enqueue(async () => {
      const result = await this.rename(p);
      if (!openDocument(p.file)?.isDirty) await this.saveTouched(p.file);
      if (result !== 'taken' || !keep) return;
      p.refused = p.to;
      if (!this.pending) this.pending = p;
      else if (this.pending.file === p.file && this.pending.index === p.index) this.pending.from = p.from;
    });
  }

  private enqueue(job: () => Promise<void>) {
    this.queue = this.queue.then(job).catch(e => this.log.appendLine(`[citations] ${e}`));
  }

  private async rename({ file, from, to }: PendingRename): Promise<'done' | 'taken' | 'kept'> {
    const read = cachedReader();
    const files = await relatedFiles(file, read);
    const count = (key: string) => [...files].reduce((n, f) => n + parseKeys(f, read(f) ?? '').filter(r => r.def && r.key === key).length, 0);
    if (count(from)) return 'kept';      // a copied entry got its own key; the original still has the citations
    if (count(to) > 1) return 'taken';   // would merge the citations of two entries
    const uses = await locate(files, read, r => !r.def && r.key === from);
    if (uses.length) {
      const edit = new vscode.WorkspaceEdit();
      for (const { doc, ref } of uses) edit.replace(doc.uri, rangeOf(doc, ref), to);
      const touched = this.touched.get(file) ?? new Map<string, number>();
      const docs = [...new Set(uses.map(u => u.doc))].filter(d => d.uri.fsPath !== file);
      const wasOurs = docs.filter(d => !d.isDirty || touched.get(d.uri.fsPath) === d.version);
      if (!await vscode.workspace.applyEdit(edit)) { this.log.appendLine(`[citations] could not rename ${from} to ${to}`); return 'kept'; }
      for (const d of wasOurs) touched.set(d.uri.fsPath, d.version);
      this.touched.set(file, touched);
      this.log.appendLine(`[citations] ${from} -> ${to}: ${uses.length} citation(s) in ${docs.length} file(s)`);
      this.onRenamed(file);
    }
    return 'done';
  }

  private async saveTouched(file: string) {
    const touched = this.touched.get(file);
    this.touched.delete(file);
    for (const [f, version] of touched ?? []) {
      const d = openDocument(f);
      if (d?.isDirty && d.version === version) await d.save(); // otherwise it has edits of the user's own
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    for (const s of this.subs) s.dispose();
  }
}

const definitions = (d: vscode.TextDocument) => refsIn(d).filter(r => r.def);

/** Go to definition, find references and rename for citation keys, Google Scholar links, and citations that follow edits to a key. */
export function registerCitations(log: vscode.OutputChannel, onRenamed: (file: string) => void): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.languages.registerDefinitionProvider(SELECTOR, provider),
    vscode.languages.registerReferenceProvider(SELECTOR, provider),
    vscode.languages.registerRenameProvider(SELECTOR, provider),
    vscode.languages.registerDocumentLinkProvider(BIB_SELECTOR, scholarProvider),
    new KeySync(log, onRenamed),
  );
}
