// VS Code side of syncing review comments with Overleaf's review panel: signing in (the session lives in
// SecretStorage), running a sync (snapshot -> planSync -> requests -> store), and a diagnostic command. The protocol
// client is overleafWeb.ts; the sync decisions are commentSync.ts.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { CommentStore } from './comments';
import { adoptMessageIds, planSync, RemoteAction, RemoteAnchor, RemoteDoc } from './commentSync';
import { docPaths, OverleafAuthError, OverleafWeb, hostCookieKey, isSignedIn, newThreadId, userName, webProjectFor } from './overleafWeb';
import { findChromium, signInWithBrowser, SignInCancelled } from './browserSignIn';
import type { OverleafSync } from './overleaf';

const COOKIE_HELP = 'In a browser signed in to Overleaf, open the project, press F12, go to Application (Chrome) or Storage (Firefox) → Cookies, and copy the value of overleaf_session2.';

export class OverleafComments implements vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private readonly running = new Map<string, Promise<void>>();   // per project root
  private signInOffered = false;
  private readonly editTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly overleaf: OverleafSync, private readonly store: CommentStore,
    private readonly log: vscode.OutputChannel) {
    this.subs.push(
      vscode.commands.registerCommand('livetex.overleaf.syncComments', () => {
        const p = this.overleaf.linkedProject();
        if (!p) { vscode.window.showInformationMessage('Open a file of a folder that is linked to an Overleaf project first.'); return; }
        return this.sync(p.root, p.remoteUrl, true);
      }),
      overleaf.onDidSyncFiles(e => {
        if (vscode.workspace.getConfiguration('livetex').get('comments.enabled', true)
          && vscode.workspace.getConfiguration('livetex.overleaf').get('syncComments', true)) void this.sync(e.root, e.remoteUrl, e.manual);
      }),
      // Local comment edits go up a couple of seconds later (only when already signed in).
      store.onDidEdit(file => {
        const p = this.overleaf.linkedProject(file);
        if (!p || !vscode.workspace.getConfiguration('livetex.overleaf').get('syncComments', true)) return;
        clearTimeout(this.editTimers.get(p.root));
        this.editTimers.set(p.root, setTimeout(() => { this.editTimers.delete(p.root); void this.sync(p.root, p.remoteUrl, false); }, 2000));
      }),
      vscode.commands.registerCommand('livetex.overleaf.checkComments', () => this.check()),
      vscode.commands.registerCommand('livetex.overleaf.signIn', () => this.signIn(this.target()?.base ?? 'https://www.overleaf.com', true)),
      vscode.commands.registerCommand('livetex.overleaf.setSession', () => this.askSession(this.target()?.base, true)),
      vscode.commands.registerCommand('livetex.overleaf.forgetSession', () => this.forgetSessions()),
    );
  }

  private target(): { base: string; projectId: string } | undefined {
    const p = this.overleaf.linkedProject();
    return p && webProjectFor(p.remoteUrl);
  }

  // ---------- session cookie ----------

  private async session(base: string, prompt: boolean, reason?: string): Promise<string | undefined> {
    const saved = await this.ctx.secrets.get(hostCookieKey(base));
    if (saved || !prompt) return saved;
    const browser = findChromium();
    const pick = await vscode.window.showInformationMessage(
      `${reason ?? 'Syncing comments needs you to be signed in to Overleaf'} (the Git token does not cover comments).`
      + (browser ? ' Sign in once in a browser window; LiveTex keeps the session in the editor\'s secret storage.' : ''),
      ...(browser ? ['Sign In with Browser'] : []), 'Paste Session Cookie…');
    if (pick === 'Sign In with Browser') return this.signIn(base, false);
    if (pick === 'Paste Session Cookie…') return this.askSession(base, false);
    return undefined;
  }

  /** Opens an installed Chromium-based browser (on a LiveTex-only profile) at the Overleaf login page. */
  private async signIn(base: string, explicit: boolean): Promise<string | undefined> {
    const browser = findChromium();
    if (!browser) {
      vscode.window.showWarningMessage('No Chrome, Edge, Brave or Chromium found. Use “LiveTex: Set Overleaf Session Cookie…” instead.');
      return undefined;
    }
    const abort = new AbortController();
    try {
      const header = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true,
        title: `Sign in to ${new URL(base).host} in the browser window that opened…`,
      }, (_p, token) => {
        token.onCancellationRequested(() => abort.abort());
        return signInWithBrowser({
          browser, base, signal: abort.signal, log: s => this.log.appendLine(s),
          profileDir: this.signInProfile(),
          isSignedIn: h => isSignedIn(base, h),
        });
      });
      await this.ctx.secrets.store(hostCookieKey(base), header);
      if (explicit) vscode.window.showInformationMessage(`Signed in to ${new URL(base).host}.`);
      return header;
    } catch (e) {
      if (e instanceof SignInCancelled) {
        if (!abort.signal.aborted) vscode.window.showWarningMessage('The sign-in window was closed before Overleaf reported you as signed in. Sign in inside that window, and leave it open: LiveTex closes it when it is done.');
      } else vscode.window.showErrorMessage(`Overleaf sign-in failed: ${(e as Error).message}`);
      return undefined;
    }
  }

  private async askSession(base: string | undefined, explicit: boolean, reason?: string): Promise<string | undefined> {
    base ??= 'https://www.overleaf.com';
    const value = await vscode.window.showInputBox({
      title: `Overleaf session for ${new URL(base).host}`,
      prompt: `${reason ? reason + ' ' : ''}Comments sync needs your Overleaf browser session (the Git token does not cover comments). ${COOKIE_HELP}`,
      placeHolder: 'overleaf_session2 value',
      password: true,
      ignoreFocusOut: true,
    });
    if (!value?.trim()) return undefined;
    await this.ctx.secrets.store(hostCookieKey(base), value.trim());
    if (explicit) vscode.window.showInformationMessage(`Overleaf session saved for ${new URL(base).host}.`);
    return value.trim();
  }

  private async forgetSessions() {
    for (const base of ['https://www.overleaf.com', this.target()?.base].filter(Boolean) as string[]) await this.ctx.secrets.delete(hostCookieKey(base));
    // The sign-in browser profile is signed in to Overleaf too: remove it, so the next sign-in really asks.
    fs.rmSync(this.signInProfile(), { recursive: true, force: true });
    vscode.window.showInformationMessage('Signed out of Overleaf in this editor (sessions and the sign-in browser profile removed).');
  }

  private signInProfile() { return path.join(this.ctx.globalStorageUri.fsPath, 'overleaf-sign-in'); }

  // ---------- sync ----------

  /** Syncs the comments of the project at `root`. `interactive`: may ask to sign in and shows errors. */
  sync(root: string, remoteUrl: string, interactive: boolean): Promise<void> {
    const prev = this.running.get(root);
    if (prev) return interactive ? prev.then(() => this.sync(root, remoteUrl, true)) : prev;
    const p = this.doSync(root, remoteUrl, interactive).finally(() => this.running.delete(root));
    this.running.set(root, p);
    return p;
  }

  private async doSync(root: string, remoteUrl: string, interactive: boolean): Promise<void> {
    const t = webProjectFor(remoteUrl);
    if (!t) { if (interactive) vscode.window.showWarningMessage('Comment sync supports overleaf.com and Overleaf Server projects linked over Git.'); return; }
    const cookie = await this.session(t.base, interactive);
    if (!cookie) {
      if (!interactive && !this.signInOffered) vscode.window.setStatusBarMessage('$(comment-discussion) Run “LiveTex: Sync Comments with Overleaf” to sign in and sync review comments', 8000);
      this.signInOffered = true;
      return;
    }
    const say = (s: string) => this.log.appendLine(`[overleaf-comments] ${s}`);
    const web = new OverleafWeb(t.base, t.projectId, cookie);
    let rt: Awaited<ReturnType<OverleafWeb['realtime']>> | undefined;
    try {
      // Snapshot of the Overleaf side: threads, and every document's text, version and comment anchors.
      const threads = await web.threads();
      rt = await web.realtime();
      const joined = await rt.connect();
      const docs = new Map<string, RemoteDoc>();
      const anchors: RemoteAnchor[] = [];
      let unsupported = 0;
      for (const [docId, p] of docPaths(joined.project.rootFolder)) {
        let d;
        try { d = await rt.joinDoc(docId); } catch { unsupported++; continue; }
        if (d.type !== 'sharejs-text-ot') { unsupported++; continue; }
        const text = d.lines.join('\n');
        docs.set(p, { docId, path: p, text, version: d.version });
        for (const c of d.comments) anchors.push({ threadId: c.op.t, docId, path: p, quote: c.op.c, offset: c.op.p });
      }
      const base = this.store.snapshotFor(root);
      const plan = planSync({
        root, local: base, remote: { threads, anchors, docs }, newThreadId,
        localText: f => vscode.workspace.textDocuments.find(d => d.uri.fsPath === f)?.getText() ?? readText(f),
      });
      if (unsupported) plan.notes.push(`${unsupported} document(s) use a format LiveTex cannot sync comments for yet.`);

      // Requests to Overleaf, one at a time. A failed one is left for the next sync.
      const byId = new Map(plan.comments.map(c => [c.id, c]));
      const bump = new Map<string, number>();
      let sent = 0;
      for (const a of plan.actions) {
        try { await this.send(web, rt, a, bump); sent++; }
        catch (e) {
          if (e instanceof OverleafAuthError) throw e;
          say(`could not ${a.kind}: ${(e as Error).message}`);
          if (a.kind === 'createThread') { const c = byId.get(a.localId); if (c) delete c.overleaf; }
          if (a.kind === 'deleteThread') plan.sentTombstones.delete(a.threadId);
        }
      }
      if (plan.actions.some(a => a.kind === 'createThread' || a.kind === 'postReply')) {
        const after = await web.threads();
        for (const c of plan.comments) if (c.overleaf && after[c.overleaf.threadId]) adoptMessageIds(c, after[c.overleaf.threadId]);
      }
      this.store.applyFor(root, base, plan.comments, plan.moved, plan.sentTombstones);

      const before = new Set(base.comments.map(c => c.id));
      const down = plan.comments.filter(c => !before.has(c.id)).length;
      say(`${path.basename(root)}: ${Object.keys(threads).length} Overleaf thread(s); ${down} new from Overleaf, ${sent} change(s) sent`);
      for (const n of plan.notes) say(`  ${n}`);
      if (down || sent) vscode.window.setStatusBarMessage(`$(comment-discussion) Overleaf comments: ${[down ? `${down} new` : '', sent ? `${sent} sent` : ''].filter(Boolean).join(', ')}`, 5000);
      else if (interactive) vscode.window.setStatusBarMessage('$(check) Overleaf comments up to date', 3000);
    } catch (e) {
      if (e instanceof OverleafAuthError) {
        await this.ctx.secrets.delete(hostCookieKey(t.base));
        say('Overleaf signed this editor out; comment sync needs a new sign-in');
        if (interactive) void this.session(t.base, true, 'Overleaf signed this editor out (the session expired or was revoked)');
        else vscode.window.setStatusBarMessage('$(warning) Overleaf comments: sign in again to sync (LiveTex: Sync Comments with Overleaf)', 8000);
      } else {
        say(`comment sync failed: ${(e as Error).message}`);
        if (interactive) vscode.window.showErrorMessage(`Comment sync with Overleaf failed: ${(e as Error).message}`);
      }
    } finally {
      await rt?.close();
    }
  }

  private async send(web: OverleafWeb, rt: Awaited<ReturnType<OverleafWeb['realtime']>>, a: RemoteAction, bump: Map<string, number>) {
    switch (a.kind) {
      case 'createThread': {
        await web.postMessage(a.threadId, a.body);
        const n = bump.get(a.docId) ?? 0;
        await rt.addCommentRange(a.docId, a.version + n, a.offset, a.quote, a.threadId);
        bump.set(a.docId, n + 1);
        for (const r of a.replies) await web.postMessage(a.threadId, r.body);
        if (a.resolved) await web.resolve(a.docId, a.threadId);
        break;
      }
      case 'postReply': await web.postMessage(a.threadId, a.body); break;
      case 'editMessage': await web.editMessage(a.threadId, a.messageId, a.body); break;
      case 'setResolved': await (a.resolved ? web.resolve(a.docId, a.threadId) : web.reopen(a.docId, a.threadId)); break;
      case 'deleteThread': await web.deleteThread(a.docId, a.threadId); break;
    }
  }

  // ---------- diagnostic ----------

  private async check() {
    const t = this.target();
    if (!t) { vscode.window.showInformationMessage('Open a file of a folder that is linked to an Overleaf project first.'); return; }
    const cookie = await this.session(t.base, true);
    if (!cookie) return;
    const say = (s: string) => this.log.appendLine(`[overleaf-comments] ${s}`);
    this.log.show(true);
    say(`checking ${t.base}/project/${t.projectId}`);
    const web = new OverleafWeb(t.base, t.projectId, cookie);
    let rt: Awaited<ReturnType<OverleafWeb['realtime']>> | undefined;
    try {
      const info = await web.open();
      say(`project page ok (real-time at ${new URL(info.wsUrl).host})`);
      const threads = await web.threads();
      say(`threads: ${Object.keys(threads).length}`);
      const ranges = await web.ranges();
      say(`docs with ranges: ${ranges.length}, comment anchors: ${ranges.reduce((a, d) => a + (d.ranges.comments?.length ?? 0), 0)}`);
      rt = await web.realtime();
      const joined = await rt.connect();
      const paths = docPaths(joined.project.rootFolder);
      say(`real-time joined "${joined.project.name ?? '?'}" as ${joined.permissionsLevel ?? '?'}; ${paths.size} docs`);
      const types = new Map<string, string>();
      let sample: { docId: string; path: string; version: number; text: string } | undefined;
      for (const [docId, p] of [...paths].slice(0, 8)) {
        try {
          const d = await rt.joinDoc(docId);
          types.set(p, d.type);
          for (const c of d.comments) {
            const th = threads[c.op.t];
            say(`  ${p}: “${c.op.c.slice(0, 40)}” by ${userName(th?.messages[0]?.user)}: ${th?.messages[0]?.content.slice(0, 60) ?? '(no messages)'}${th?.resolved ? ' [resolved]' : ''}`);
          }
          if (!sample && d.type === 'sharejs-text-ot' && /\.tex$/i.test(p)) sample = { docId, path: p, version: d.version, text: d.lines.join('\n') };
        } catch (e) { types.set(p, `error: ${(e as Error).message}`); }
      }
      say(`document types: ${[...types].map(([p, ty]) => `${p}=${ty}`).join(', ')}`);
      const writable = !!sample && joined.permissionsLevel !== 'readOnly';
      say(writable ? 'result: comments can be read, and new comments can be anchored (classic documents).'
        : 'result: comments can be read; adding anchors is not possible here (read-only access or no classic .tex document).');
      if (!writable || !sample) return;
      const pick = await vscode.window.showInformationMessage(
        `Overleaf comments: reading works. Add a test comment to ${sample.path} on Overleaf to check writing? You can delete it right after.`, 'Add Test Comment');
      if (pick !== 'Add Test Comment') return;
      const line = sample.text.split('\n').findIndex(l => l.trim().length > 3);
      const offset = sample.text.split('\n').slice(0, Math.max(0, line)).reduce((a, l) => a + l.length + 1, 0);
      const quote = sample.text.split('\n')[Math.max(0, line)].trim().slice(0, 30);
      const pos = offset + sample.text.split('\n')[Math.max(0, line)].indexOf(quote);
      const threadId = newThreadId();
      await web.postMessage(threadId, 'LiveTex test comment (safe to delete).');
      await rt.addCommentRange(sample.docId, sample.version, pos, quote, threadId);
      const after = await web.threads();
      const ok = !!after[threadId];
      say(ok ? `wrote test thread ${threadId} on “${quote}” in ${sample.path}` : 'test thread was not found after writing');
      const del = await vscode.window.showInformationMessage(
        ok ? `Test comment added on “${quote}” in ${sample.path}. Check Overleaf's review panel, then delete it.` : 'Writing the test comment failed; see the LiveTex output.',
        ...(ok ? ['Delete Test Comment'] : []));
      if (del === 'Delete Test Comment') { await web.deleteThread(sample.docId, threadId); say('test thread deleted'); }
    } catch (e) {
      if (e instanceof OverleafAuthError) {
        await this.ctx.secrets.delete(hostCookieKey(t.base));
        say('the session was rejected; it has been forgotten');
        void this.session(t.base, true, 'Overleaf signed this editor out (the session expired or was revoked)');
      } else say(`failed: ${(e as Error).message}`);
    } finally {
      await rt?.close();
    }
  }

  dispose() { for (const t of this.editTimers.values()) clearTimeout(t); for (const s of this.subs) s.dispose(); }
}

function readText(file: string): string | undefined {
  try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}
