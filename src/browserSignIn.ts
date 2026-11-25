// Sign in to Overleaf in a real browser window and take the session from it, so nobody has to copy cookies out of
// DevTools. LiveTex starts an installed Chromium-based browser on its own profile (never the user's), talks to it over
// --remote-debugging-pipe (no network port is opened), waits until the user has signed in, reads the session cookie
// and closes the window. The profile is kept, so later sign-ins are usually automatic. No vscode imports.
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export class SignInCancelled extends Error { constructor() { super('Sign-in window closed.'); } }

/** Installed Chromium-based browsers, most common first. */
export function findChromium(env = process.env, platform = process.platform, exists = fs.existsSync): string | undefined {
  const candidates: string[] = [];
  if (platform === 'win32') {
    for (const root of [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean) as string[]) {
      candidates.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else if (platform === 'darwin') {
    for (const app of ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi'])
      for (const root of ['/Applications', path.join(os.homedir(), 'Applications')]) candidates.push(path.join(root, `${app}.app`, 'Contents', 'MacOS', app));
  } else {
    for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean))
      for (const b of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave', 'brave-browser', 'vivaldi'])
        candidates.push(path.join(dir, b));
    candidates.push('/snap/bin/chromium', '/var/lib/flatpak/exports/bin/com.google.Chrome');
  }
  return candidates.find(c => { try { return exists(c); } catch { return false; } });
}

/** Chrome DevTools Protocol over the pipe pair a browser opens with --remote-debugging-pipe (fd 3 in, fd 4 out). */
class PipeCdp {
  private nextId = 1;
  private buf = '';
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  closed = false;

  constructor(private readonly proc: ChildProcess) {
    const out = proc.stdio[4] as NodeJS.ReadableStream;
    out.setEncoding('utf8');
    out.on('data', (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const msg = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        let m: any;
        try { m = JSON.parse(msg); } catch { continue; }
        const p = m.id !== undefined && this.pending.get(m.id);
        if (p) { this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
      }
    });
    proc.on('exit', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new SignInCancelled());
      this.pending.clear();
    });
  }

  send(method: string, params: object = {}): Promise<any> {
    if (this.closed) return Promise.reject(new SignInCancelled());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      (this.proc.stdio[3] as NodeJS.WritableStream).write(JSON.stringify({ id, method, params }) + '\0');
    });
  }
}

export interface SignInOptions {
  browser: string;
  profileDir: string;
  /** e.g. https://www.overleaf.com */
  base: string;
  /** Resolves true when `cookieHeader` belongs to a signed-in user (asks Overleaf). */
  isSignedIn: (cookieHeader: string) => Promise<boolean>;
  timeoutMs?: number;
  log?: (s: string) => void;
  signal?: AbortSignal;
  /** Tests only: no window. */
  headless?: boolean;
}

/** Opens the browser at the login page and resolves with the signed-in session's cookie header. */
export async function signInWithBrowser(o: SignInOptions): Promise<string> {
  fs.mkdirSync(o.profileDir, { recursive: true });
  const proc = spawn(o.browser, [
    `--user-data-dir=${o.profileDir}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-sync', ...(o.headless ? ['--headless=new'] : ['--new-window']), `${o.base}/login`,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const cdp = new PipeCdp(proc);
  o.log?.(`[sign-in] opened ${path.basename(o.browser)} (pid ${proc.pid}) at ${o.base}/login`);
  proc.on('exit', code => o.log?.(`[sign-in] browser exited (code ${code})`));
  const host = new URL(o.base).hostname.replace(/^www\./, '');
  const deadline = Date.now() + (o.timeoutMs ?? 10 * 60_000);
  try {
    let lastTried = '';
    for (let tick = 0; Date.now() < deadline; tick++) {
      if (o.signal?.aborted || cdp.closed) throw new SignInCancelled();
      const { cookies } = await cdp.send('Storage.getCookies') as { cookies: { name: string; value: string; domain: string }[] };
      const mine = cookies.filter(c => c.domain.replace(/^\./, '').endsWith(host));
      const session = mine.find(c => /^(overleaf_session2|overleaf\.sid|sharelatex\.sid)$/.test(c.name));
      // Anonymous visitors get a session cookie too, and signing in may upgrade it in place: ask Overleaf whenever
      // the value changes, and every 5 s regardless.
      if (session && (session.value !== lastTried || tick % 5 === 0)) {
        lastTried = session.value;
        const header = mine.map(c => `${c.name}=${c.value}`).join('; ');
        const ok = await o.isSignedIn(header);
        o.log?.(`[sign-in] session check: ${ok ? 'signed in' : 'not signed in yet'}`);
        if (ok) return header;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Timed out waiting for the Overleaf sign-in.');
  } finally {
    if (!cdp.closed) { await cdp.send('Browser.close').catch(() => undefined); }
    setTimeout(() => { if (!cdp.closed) proc.kill(); }, 3000);
  }
}
