// The part of the `vscode` API the build code touches. `npm test` aliases the `vscode` module to this file.
export class EventEmitter<T> {
  private readonly listeners = new Set<(e: T) => void>();
  readonly event = (l: (e: T) => void) => { this.listeners.add(l); return { dispose: () => { this.listeners.delete(l); } }; };
  fire(e: T) { for (const l of [...this.listeners]) l(e); }
  dispose() { this.listeners.clear(); }
}

export interface FakeDocument { uri: { scheme: string; fsPath: string }; isDirty: boolean; text: string; getText(): string }

/** `livetex.*` settings; anything not listed gets the default the code asks for. */
export const settings: Record<string, unknown> = {};

export const workspace = {
  textDocuments: [] as FakeDocument[],
  workspaceFolders: undefined,
  isTrusted: true,
  getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key in settings ? settings[key] : fallback) }),
  getWorkspaceFolder: () => undefined,
  findFiles: async () => [],
};
export const window = { setStatusBarMessage() { /* no UI */ } };
export const Uri = { file: (fsPath: string) => ({ scheme: 'file', fsPath }) };
export const ProgressLocation = { Notification: 15 };

export function openDoc(fsPath: string, text: string, o: { dirty?: boolean; scheme?: string } = {}): FakeDocument {
  const doc: FakeDocument = { uri: { scheme: o.scheme ?? 'file', fsPath }, isDirty: !!o.dirty, text, getText() { return this.text; } };
  workspace.textDocuments.push(doc);
  return doc;
}

export function closeAll() { workspace.textDocuments = []; }

export function reset() {
  closeAll();
  for (const k of Object.keys(settings)) delete settings[k];
}
