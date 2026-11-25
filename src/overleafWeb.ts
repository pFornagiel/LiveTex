// Client for the parts of Overleaf's web app that review comments need. Overleaf has no public API for comments
// (they are not part of its Git bridge), so this speaks the same private HTTP + socket.io protocol as the
// overleaf.com editor, authenticated with the user's browser session cookie. No vscode imports: unit-tested against
// a fake server in test/overleafWeb.test.ts.
//
// Protocol (from github.com/overleaf/overleaf):
//   GET  /project/:id                              project page; <meta name="ol-csrfToken|ol-wsUrl|ol-user_id">
//   GET  /project/:id/threads                      { threadId: { messages: [...], resolved? } }
//   GET  /project/:id/ranges                       [{ id: docId, ranges: { comments: [{ id, op: { c, p, t } }] } }]
//   POST /project/:id/thread/:t/messages           { content }    (also creates the thread)
//   POST /project/:id/thread/:t/messages/:m/edit   { content }
//   DELETE /project/:id/thread/:t/messages/:m
//   POST /project/:id/doc/:d/thread/:t/resolve | /reopen,   DELETE /project/:id/doc/:d/thread/:t
//   socket.io 0.9 (xhr-polling) at ol-wsUrl:  joinProjectResponse event, joinDoc, applyOtUpdate { op: [{ c, p, t }] }
import * as crypto from 'crypto';

export class OverleafAuthError extends Error {
  constructor(message = 'Overleaf did not accept the session cookie (signed out or expired).') { super(message); }
}
export class OverleafError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

type Fetch = typeof fetch;

// ---------- cookies ----------

/** Accepts what people copy from the browser: a whole Cookie header, `name=value`, or a bare session value. */
export function parseCookieInput(input: string, defaultName = 'overleaf_session2'): Map<string, string> {
  const jar = new Map<string, string>();
  const s = input.trim().replace(/^cookie:\s*/i, '');
  if (!s) return jar;
  if (!s.includes('=')) { jar.set(defaultName, s); return jar; }
  for (const part of s.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return jar;
}

export class CookieJar {
  constructor(readonly cookies: Map<string, string>) {}
  header(): string { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  /** Keeps cookies the server sets (session refresh, load-balancer stickiness). */
  absorb(res: Response) {
    const list = typeof (res.headers as any).getSetCookie === 'function' ? (res.headers as any).getSetCookie() as string[]
      : (res.headers.get('set-cookie') ?? '').split(/,(?=\s*[^;=\s]+=)/).filter(Boolean);
    for (const c of list) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
}

// ---------- project page ----------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" };
const unescapeHtml = (s: string) => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
  if (ENTITIES[e.toLowerCase()]) return ENTITIES[e.toLowerCase()];
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return m;
});

/** Value of `<meta name="…" content="…">` in the project page (JSON-typed metas are parsed). */
export function readMeta(html: string, name: string): any {
  const re = new RegExp(`<meta\\b[^>]*\\bname="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`, 'i');
  const tag = re.exec(html)?.[0];
  if (!tag) return undefined;
  const content = /\bcontent="([^"]*)"/i.exec(tag)?.[1];
  if (content === undefined) return undefined;
  const value = unescapeHtml(content);
  if (/\bdata-type="json"/i.test(tag)) { try { return JSON.parse(value); } catch { return undefined; } }
  return value;
}

export interface ProjectInfo { csrfToken: string; wsUrl: string; userId?: string }

// ---------- REST types ----------

export interface RemoteUser { id?: string; first_name?: string; last_name?: string; email?: string }
export interface RemoteMessage { id: string; content: string; timestamp: number; user_id?: string; user?: RemoteUser }
export interface RemoteThread { messages: RemoteMessage[]; resolved?: boolean; resolved_at?: string; resolved_by_user?: RemoteUser }
export interface RemoteCommentRange { id: string; op: { c: string; p: number; t: string } }
export interface DocRanges { id: string; ranges: { comments?: RemoteCommentRange[] } }

export function userName(u?: RemoteUser): string {
  const n = [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim();
  return n || u?.email?.replace(/@.*/, '') || 'Overleaf user';
}

/** Thread ids are ObjectId-shaped (24 hex), like RangesTracker.generateId in Overleaf's editor. */
export function newThreadId(): string {
  return Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + crypto.randomBytes(8).toString('hex');
}

/** Lines from joinDoc arrive UTF-8 encoded as latin1 (`unescape(encodeURIComponent(s))`); this undoes that. */
export function decodeUtf8(s: string): string {
  return Buffer.from(s, 'latin1').toString('utf8');
}

// ---------- project tree (from joinProjectResponse) ----------

interface Folder { name: string; docs?: { _id: string; name: string }[]; folders?: Folder[] }

/** docId -> project-relative path ("chapters/intro.tex"). */
export function docPaths(rootFolder: Folder[] | Folder | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (f: Folder, prefix: string) => {
    for (const d of f.docs ?? []) out.set(d._id, prefix + d.name);
    for (const sub of f.folders ?? []) walk(sub, prefix + sub.name + '/');
  };
  const root = Array.isArray(rootFolder) ? rootFolder[0] : rootFolder;
  if (root) walk(root, '');
  return out;
}

// ---------- the client ----------

export class OverleafWeb {
  readonly jar: CookieJar;
  private info?: ProjectInfo;

  /** `base`: e.g. https://www.overleaf.com */
  constructor(readonly base: string, readonly projectId: string, cookie: string | Map<string, string>, private readonly fetchImpl: Fetch = fetch) {
    this.jar = new CookieJar(typeof cookie === 'string' ? parseCookieInput(cookie) : cookie);
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { cookie: this.jar.header(), accept: 'application/json', 'user-agent': 'LiveTex' };
    if (method !== 'GET') {
      headers['x-csrf-token'] = (await this.open()).csrfToken;
      if (body !== undefined) headers['content-type'] = 'application/json';
    }
    const res = await this.fetchImpl(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    this.jar.absorb(res);
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400 && /\/login\b/.test(res.headers.get('location') ?? ''))) {
      throw new OverleafAuthError();
    }
    if (!res.ok) throw new OverleafError(`${method} ${path}: HTTP ${res.status}`, res.status);
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Loads the project page once: CSRF token and real-time URL. Also the check that the cookie works. */
  async open(): Promise<ProjectInfo> {
    if (this.info) return this.info;
    const res = await this.request('GET', `/project/${this.projectId}`);
    const html = await res.text();
    const csrfToken = readMeta(html, 'ol-csrfToken');
    if (!csrfToken) throw new OverleafAuthError('Overleaf did not show the project editor (signed out, or no access to this project?).');
    const ws = readMeta(html, 'ol-wsUrl');
    this.info = { csrfToken, wsUrl: new URL(ws || '/socket.io', this.base).toString(), userId: readMeta(html, 'ol-user_id') };
    return this.info;
  }

  threads() { return this.json<Record<string, RemoteThread>>('GET', `/project/${this.projectId}/threads`); }
  ranges() { return this.json<DocRanges[]>('GET', `/project/${this.projectId}/ranges`); }
  postMessage(threadId: string, content: string) {
    return this.json<RemoteMessage | undefined>('POST', `/project/${this.projectId}/thread/${threadId}/messages`, { content });
  }
  editMessage(threadId: string, messageId: string, content: string) {
    return this.json<void>('POST', `/project/${this.projectId}/thread/${threadId}/messages/${messageId}/edit`, { content });
  }
  deleteMessage(threadId: string, messageId: string) {
    return this.json<void>('DELETE', `/project/${this.projectId}/thread/${threadId}/messages/${messageId}`);
  }
  resolve(docId: string, threadId: string) { return this.json<void>('POST', `/project/${this.projectId}/doc/${docId}/thread/${threadId}/resolve`, {}); }
  reopen(docId: string, threadId: string) { return this.json<void>('POST', `/project/${this.projectId}/doc/${docId}/thread/${threadId}/reopen`, {}); }
  deleteThread(docId: string, threadId: string) { return this.json<void>('DELETE', `/project/${this.projectId}/doc/${docId}/thread/${threadId}`); }

  async realtime(): Promise<Realtime> {
    const info = await this.open();
    return new Realtime(info.wsUrl, this.projectId, this.jar, this.fetchImpl);
  }
}

// ---------- socket.io 0.9 over xhr-polling ----------

/** Frames in one polling body: either one frame, or `�<len>�<frame>` repeated. */
export function decodePayload(body: string): string[] {
  if (!body.startsWith('�')) return body ? [body] : [];
  const out: string[] = [];
  let i = 0;
  while (i < body.length && body[i] === '�') {
    const j = body.indexOf('�', i + 1);
    const len = Number(body.slice(i + 1, j));
    out.push(body.slice(j + 1, j + 1 + len));
    i = j + 1 + len;
  }
  return out;
}
export function encodePayload(frames: string[]): string {
  return frames.length === 1 ? frames[0] : frames.map(f => `�${f.length}�${f}`).join('');
}

export interface Frame { type: number; id?: string; ack?: boolean; data: string }
export function parseFrame(frame: string): Frame {
  const m = /^(\d):([^:]*):([^:]*):?([\s\S]*)$/.exec(frame);
  if (!m) return { type: -1, data: frame };
  const id = m[2] ? m[2].replace(/\+$/, '') : undefined;
  return { type: +m[1], id, ack: m[2].endsWith('+'), data: m[4] };
}

export interface JoinProjectResponse { publicId?: string; project: { _id?: string; name?: string; rootFolder?: Folder[] }; permissionsLevel?: string }
export interface JoinedDoc { lines: string[]; version: number; comments: RemoteCommentRange[]; type: string }

export class Realtime {
  private sid?: string;
  private url = '';
  private query = '';
  private rejectConnect?: (e: Error) => void;
  private open = false;
  private nextId = 1;
  private readonly acks = new Map<string, { resolve: (args: any[]) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Map<string, ((...args: any[]) => void)[]>();
  private polling?: Promise<void>;
  private readonly abort = new AbortController();

  constructor(private readonly wsUrl: string, private readonly projectId: string, private readonly jar: CookieJar, private readonly fetchImpl: Fetch, private readonly timeoutMs = 30_000) {}

  on(event: string, fn: (...args: any[]) => void) { (this.listeners.get(event) ?? this.listeners.set(event, []).get(event)!).push(fn); }

  private async http(method: 'GET' | 'POST', url: string, body?: string): Promise<string> {
    const res = await this.fetchImpl(url, {
      method, body, redirect: 'manual', signal: method === 'GET' ? this.abort.signal : undefined,
      headers: { cookie: this.jar.header(), 'user-agent': 'LiveTex', ...(body !== undefined ? { 'content-type': 'text/plain;charset=UTF-8' } : {}) },
    });
    this.jar.absorb(res);
    if (res.status === 401 || res.status === 403) throw new OverleafAuthError();
    if (!res.ok) throw new OverleafError(`real-time ${method}: HTTP ${res.status}`, res.status);
    return res.text();
  }

  /** Handshake, then wait for Overleaf to join us to the project (it does that by itself for ?projectId=). */
  async connect(): Promise<JoinProjectResponse> {
    const u = new URL(this.wsUrl);
    const resource = u.pathname.replace(/^\/+|\/+$/g, '') || 'socket.io';
    const base = `${u.origin}/${resource}/1`;
    // Like socket.io-client 0.9, the connect query goes on every request: Overleaf's load balancer routes on it.
    this.query = `projectId=${this.projectId}`;
    const hs = await this.http('GET', `${base}/?${this.query}&t=${Date.now()}`);
    const [sid, , , transports] = hs.split(':');
    if (!sid || !/xhr-polling/.test(transports ?? '')) throw new OverleafError(`Unexpected real-time handshake: ${hs.slice(0, 80)}`);
    this.sid = sid;
    this.url = `${base}/xhr-polling/${sid}`;
    this.open = true;
    const joined = new Promise<JoinProjectResponse>((resolve, reject) => {
      const t = setTimeout(() => reject(new OverleafError('Overleaf did not join the project in time.')), this.timeoutMs);
      this.rejectConnect = e => { clearTimeout(t); reject(e); };
      this.on('joinProjectResponse', (r: JoinProjectResponse) => { clearTimeout(t); resolve(r); });
      this.on('connectionRejected', (e: { message?: string }) => {
        clearTimeout(t);
        reject(/session|auth|login/i.test(e?.message ?? '') ? new OverleafAuthError() : new OverleafError(`Overleaf rejected the connection: ${e?.message ?? 'unknown'}`));
      });
    });
    this.polling = this.pollLoop();
    return joined;
  }

  private async pollLoop() {
    while (this.open) {
      let body: string;
      try { body = await this.http('GET', `${this.url}?${this.query}&t=${Date.now()}`); }
      catch (e) { if (this.open) this.fail(e as Error); return; }
      for (const f of decodePayload(body)) this.handle(parseFrame(f));
    }
  }

  private handle(f: Frame) {
    switch (f.type) {
      case 0: this.fail(new OverleafError('Overleaf closed the real-time connection.')); break;
      case 2: void this.send(['2::']).catch(() => undefined); break;   // heartbeat
      case 5: {
        let ev: { name: string; args?: any[] };
        try { ev = JSON.parse(f.data); } catch { return; }
        for (const fn of this.listeners.get(ev.name) ?? []) fn(...(ev.args ?? []));
        break;
      }
      case 6: {
        const m = /^(\d+)\+?([\s\S]*)$/.exec(f.data);
        const a = m && this.acks.get(m[1]);
        if (!m || !a) return;
        this.acks.delete(m[1]);
        let args: any[] = [];
        try { args = m[2] ? JSON.parse(m[2]) : []; } catch { /* keep [] */ }
        a.resolve(args);
        break;
      }
      case 7: {
        // socket.io 0.9 error packet: "<reason>+<advice>"
        const reason = ['transport not supported', 'client not handshaken', 'unauthorized'][Number(f.data.split('+')[0])] ?? f.data;
        this.fail(reason === 'unauthorized' ? new OverleafAuthError() : new OverleafError(`Overleaf real-time error: ${reason}`));
        break;
      }
    }
  }

  private fail(e: Error) {
    this.open = false;
    this.rejectConnect?.(e);
    for (const a of this.acks.values()) a.reject(e);
    this.acks.clear();
  }

  private async send(frames: string[]) { await this.http('POST', `${this.url}?${this.query}&t=${Date.now()}`, encodePayload(frames)); }

  /** Emits an event with an acknowledgement; resolves with the ack's arguments. */
  emit(name: string, ...args: unknown[]): Promise<any[]> {
    if (!this.open) return Promise.reject(new OverleafError('Not connected to Overleaf.'));
    const id = String(this.nextId++);
    const p = new Promise<any[]>((resolve, reject) => {
      const t = setTimeout(() => { this.acks.delete(id); reject(new OverleafError(`Overleaf did not answer ${name}.`)); }, this.timeoutMs);
      this.acks.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
    });
    this.send([`5:${id}+::${JSON.stringify({ name, args })}`]).catch(e => this.acks.get(id)?.reject(e));
    return p;
  }

  /** Opens a document: its text (decoded), version and comment anchors. Only classic (ShareJS) documents. */
  async joinDoc(docId: string): Promise<JoinedDoc> {
    const [err, lines, version, , ranges, type = 'sharejs-text-ot'] = await this.emit('joinDoc', docId, -1, { encodeRanges: true });
    if (err) throw new OverleafError(`Overleaf could not open the document: ${err.message ?? JSON.stringify(err)}`);
    const comments: RemoteCommentRange[] = (ranges?.comments ?? []).map((c: RemoteCommentRange) => ({ ...c, op: { ...c.op, c: decodeUtf8(c.op.c) } }));
    return { lines: (lines as string[]).map(decodeUtf8), version, comments, type };
  }

  /** Anchors thread `threadId` to `text` at offset `pos` of the document (UTF-16 offsets into lines.join('\n')). */
  async addCommentRange(docId: string, version: number, pos: number, text: string, threadId: string): Promise<void> {
    const [err] = await this.emit('applyOtUpdate', docId, { doc: docId, op: [{ c: text, p: pos, t: threadId }], v: version });
    if (err) throw new OverleafError(`Overleaf rejected the comment anchor: ${err.message ?? JSON.stringify(err)}`);
  }

  async close() {
    if (!this.open) return;
    this.open = false;
    for (const a of this.acks.values()) a.reject(new OverleafError('Connection closed.'));
    this.acks.clear();
    try { await this.send(['0::']); } catch { /* already gone */ }
    this.abort.abort();   // ends the long-poll that is waiting for server messages
    await this.polling?.catch(() => undefined);
  }
}

/** Web base URL and project id for an Overleaf git remote (git.overleaf.com/<id> or <host>/git/<id>). */
export function webProjectFor(remoteUrl: string): { base: string; projectId: string } | undefined {
  const cloud = /^https?:\/\/git\.overleaf\.com\/([0-9a-f]{24})/i.exec(remoteUrl);
  if (cloud) return { base: 'https://www.overleaf.com', projectId: cloud[1] };
  const self = /^(https?:\/\/[^/]+)\/git\/([0-9a-f]{24})/i.exec(remoteUrl);
  if (self) return { base: self[1], projectId: self[2] };
  return undefined;
}

/** SecretStorage key for the session cookie of an Overleaf host. */
export function hostCookieKey(base: string): string {
  let host = base;
  try { host = new URL(base).host; } catch { /* keep as is */ }
  return `livetex.overleafSession:${host}`;
}

/** True when the cookie header belongs to a signed-in user (anonymous sessions are redirected to /login). */
export async function isSignedIn(base: string, cookieHeader: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  const res = await fetchImpl(`${base}/user/settings`, { headers: { cookie: cookieHeader, 'user-agent': 'LiveTex' }, redirect: 'manual' });
  return res.status === 200;
}
