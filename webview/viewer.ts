// PDF viewer that runs inside the webview. Bundled by esbuild into media/viewer.js.
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

declare const acquireVsCodeApi: () => { postMessage(m: unknown): void; setState(s: unknown): void; getState(): any };
declare global { interface Window { __LL: { worker: string; wasm: string; fonts: string; name: string; root: string } } }

const vscode = acquireVsCodeApi();
const cfg = window.__LL;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = $('viewer'), pagesEl = $('pages'), empty = $('empty'), emptyText = $('empty-text');
const statusEl = $('status'), statusText = $('status-text'), problemsBtn = $('problems'), pageInfo = $('pageinfo');
const zoomLabel = $('zoom-label'), installBtn = $('install'), overleafBtn = $('overleaf'), overleafText = $('overleaf-text');

const GAP = 12;          // px between pages (must match CSS)
const MIN_ZOOM = 0.25, MAX_ZOOM = 5;

interface PageSlot { el: HTMLDivElement; canvas?: HTMLCanvasElement; w: number; h: number; renderedKey?: string; task?: RenderTask }

let doc: PDFDocumentProxy | undefined;
let docTask: PDFDocumentLoadingTask | undefined;
let sizes: { w: number; h: number }[] = [];   // pt at scale 1
const slots: PageSlot[] = [];
let fit = true;                                 // fit-to-width mode
let zoom = 1;
let docSeq = 0;
// Timestamps for perf checks from devtools/CDP: when a PDF arrived and when its first pages were on screen.
const stats = { received: [] as number[], shown: [] as number[], stage: 'init' };
(window as any).__llStats = stats;
(window as any).__llDebug = { pdfjs, get doc() { return doc; }, get data() { return latestData; }, worker: () => workerReady };
const saved = vscode.getState() ?? {};
if (typeof saved.zoom === 'number') { zoom = saved.zoom; fit = !!saved.fit; }

// ----- pdf.js worker (webviews can't load a cross-origin worker URL directly, so go through a blob) -----
// One explicit PDFWorker owned by us: documents passed `worker:` never tear it down when they are destroyed.
// (With GlobalWorkerOptions.workerPort every loading task shares *and owns* a cached worker, so destroying
// the previous document killed the worker under the next one and the preview froze.)
const workerReady = (async () => {
  const src = await (await fetch(cfg.worker)).text();
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  return pdfjs.PDFWorker.create({ port: new Worker(url, { type: 'module' }) });
})();

// ----- layout -----
function scale(): number {
  if (!fit || !sizes.length) return zoom;
  const maxW = Math.max(...sizes.map(s => s.w));
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, (viewer.clientWidth - 2 * GAP) / maxW));
}

/** Where the reader is looking: page index + fraction into it. Survives re-layout. */
function anchor(): { page: number; frac: number } {
  const top = viewer.scrollTop + 1;
  for (let i = 0; i < slots.length; i++) {
    const el = slots[i].el;
    if (el.offsetTop + el.offsetHeight + GAP > top) return { page: i, frac: Math.max(0, (top - el.offsetTop) / el.offsetHeight) };
  }
  return { page: 0, frac: 0 };
}

function layout(keep = anchor()) {
  const s = scale();
  while (slots.length > sizes.length) slots.pop()!.el.remove();
  while (slots.length < sizes.length) {
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = String(slots.length + 1);
    pagesEl.appendChild(el);
    slots.push({ el, w: 0, h: 0 });
  }
  sizes.forEach((sz, i) => {
    const slot = slots[i];
    slot.w = Math.floor(sz.w * s); slot.h = Math.floor(sz.h * s);
    slot.el.style.width = slot.w + 'px';
    slot.el.style.height = slot.h + 'px';
  });
  if (slots[keep.page]) viewer.scrollTop = slots[keep.page].el.offsetTop + keep.frac * slots[keep.page].el.offsetHeight - 1;
  zoomLabel.textContent = fit ? 'Fit' : Math.round(s * 100) + '%';
  vscode.setState({ ...(vscode.getState() ?? {}), zoom, fit, root: cfg.root });
  drawMarkers();
  scheduleRender();
}

function visiblePages(margin = 1): number[] {
  const top = viewer.scrollTop, bottom = top + viewer.clientHeight;
  const res: number[] = [];
  for (let i = 0; i < slots.length; i++) {
    const el = slots[i].el;
    if (el.offsetTop + el.offsetHeight >= top && el.offsetTop <= bottom) res.push(i);
  }
  if (!res.length) return res;
  for (let m = 1; m <= margin; m++) {
    if (res[0] - m >= 0) res.unshift(res[0] - m);
    if (res[res.length - 1] + 1 < slots.length) res.push(res[res.length - 1] + 1);
  }
  return res;
}

// Yield to the event loop with a macrotask. Unlike requestAnimationFrame this keeps running when the
// window is not being painted (occluded/unfocused Electron windows stop producing frames), so a fresh
// PDF is always ready the moment the panel is looked at again.
const yieldChannel = new MessageChannel();
const yieldQueue: (() => void)[] = [];
yieldChannel.port1.onmessage = () => yieldQueue.shift()?.();
const nextTick = (fn: () => void) => { yieldQueue.push(fn); yieldChannel.port2.postMessage(0); };

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  nextTick(() => { renderQueued = false; void renderVisible(); });
}

async function renderVisible() {
  if (!doc) return;
  const d = doc, seq = docSeq, s = scale(), dpr = window.devicePixelRatio || 1;
  const pages = visiblePages();
  await Promise.all(pages.map(async i => {
    const slot = slots[i];
    const key = `${seq}@${s.toFixed(4)}@${dpr}`;
    if (slot.renderedKey === key) return;
    slot.renderedKey = key;
    slot.task?.cancel();
    let page: PDFPageProxy;
    try { page = await d.getPage(i + 1); } catch { return; }
    if (seq !== docSeq) return;
    const vp = page.getViewport({ scale: s * dpr });
    // Draw off-screen, then swap: the previous bitmap stays visible until the new one is ready (no flicker).
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    const task = page.render({ canvas, viewport: vp });
    task.onContinue = (cont: () => void) => nextTick(cont);
    slot.task = task;
    try { await task.promise; } catch { if (slot.renderedKey === key) slot.renderedKey = undefined; return; }
    if (seq !== docSeq || slot.task !== task) return;
    slot.task = undefined;
    if (slot.canvas) slot.canvas.replaceWith(canvas); else slot.el.prepend(canvas);
    slot.canvas = canvas;
  }));
  updatePageInfo();
}

function updatePageInfo() {
  const a = anchor();
  pageInfo.textContent = slots.length ? `${Math.min(a.page + (a.frac > 0.6 ? 2 : 1), slots.length)} / ${slots.length}` : '– / –';
}

// ----- loading a new PDF -----
let loading: Promise<void> = Promise.resolve();
let latestData: Uint8Array | undefined;

function loadPdf(data: Uint8Array) {
  stats.received.push(Date.now());
  latestData = data;
  // Serialize loads; if several PDFs arrive while one is loading, only the newest is rendered.
  // The watchdog guarantees one stuck load can never block every later PDF.
  loading = loading.then(() => Promise.race([load(data), new Promise<void>(r => setTimeout(r, 20000))]));
}

async function load(data: Uint8Array) {
  {
    if (latestData !== data) return;
    stats.stage = 'worker';
    const worker = await workerReady;
    stats.stage = 'parse';
    let next: PDFDocumentProxy;
    const task = pdfjs.getDocument({ data: data.slice(), worker, wasmUrl: cfg.wasm, standardFontDataUrl: cfg.fonts });
    try {
      next = await task.promise;
    } catch (e) {
      setStatus('error', `Could not read PDF: ${e}`);
      return;
    }
    stats.stage = 'sizes';
    const newSizes: { w: number; h: number }[] = [];
    for (let i = 1; i <= next.numPages; i++) {
      const vp = (await next.getPage(i)).getViewport({ scale: 1 });
      newSizes.push({ w: vp.width, h: vp.height });
    }
    const keep = anchor();
    const oldTask = docTask;
    doc = next; docTask = task; docSeq++; sizes = newSizes;
    for (const s of slots) s.renderedKey = undefined;
    empty.classList.add('hidden');
    layout(keep);
    stats.stage = 'render';
    await renderVisible();
    stats.stage = 'idle';
    stats.shown.push(Date.now());
    void oldTask?.destroy();
  }
}

// ----- status -----
function setStatus(state: string, text: string, errors = 0, warnings = 0) {
  statusEl.className = 'st-' + state;
  statusText.textContent = text;
  const n = errors + warnings;
  problemsBtn.classList.toggle('hidden', n === 0);
  problemsBtn.className = n ? `pill ${errors ? 'err' : 'warn'}` : 'pill hidden';
  problemsBtn.textContent = errors ? `${errors} error${errors > 1 ? 's' : ''}${warnings ? `, ${warnings} warning${warnings > 1 ? 's' : ''}` : ''}`
    : `${warnings} warning${warnings > 1 ? 's' : ''}`;
  if (!doc) {
    empty.classList.remove('hidden');
    empty.classList.toggle('busy', state === 'compiling');
    installBtn.classList.toggle('hidden', state !== 'no-engine');
    emptyText.textContent = state === 'no-engine'
      ? 'No TeX engine found. Download Tectonic (self-contained, no system changes) or set "livetex.engine" to use an existing TeX Live.'
      : state === 'compiling' ? `Compiling ${cfg.name}… (the very first run downloads LaTeX packages and may take a minute)`
      : state === 'error' ? `${text}. Check the Problems panel.` : text;
  }
}

// ----- Overleaf sync button (only for documents in a linked Overleaf project) -----
function setOverleaf(b?: { state: string; label: string; tooltip: string }) {
  overleafBtn.classList.toggle('hidden', !b);
  if (!b) return;
  overleafBtn.className = 'ol-' + b.state;
  overleafText.textContent = b.state === 'synced' ? '' : b.label;
  overleafBtn.title = b.tooltip;
}

// ----- SyncTeX highlight -----
function highlight(m: { page: number; x: number; y: number; w: number; h: number; reveal: boolean }) {
  const slot = slots[m.page - 1];
  if (!slot) return;
  const s = scale(), pad = 2;
  document.querySelectorAll('.hl').forEach(e => e.remove());
  const hl = document.createElement('div');
  hl.className = 'hl';
  Object.assign(hl.style, {
    left: m.x * s - pad + 'px', top: m.y * s - pad + 'px',
    width: m.w * s + 2 * pad + 'px', height: m.h * s + 2 * pad + 'px',
  });
  slot.el.appendChild(hl);
  setTimeout(() => hl.classList.add('fade'), 1400);
  setTimeout(() => hl.remove(), 2600);
  const y = slot.el.offsetTop + m.y * s;
  const inView = y > viewer.scrollTop + 30 && y < viewer.scrollTop + viewer.clientHeight - 30;
  if (m.reveal || !inView) viewer.scrollTo({ top: y - viewer.clientHeight / 3, behavior: inView ? 'smooth' : 'auto' });
}

// ----- input -----
function setZoom(z: number, f = false) {
  const a = anchor();
  fit = f;
  zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
  layout(a);
}

$('zoom-in').onclick = () => setZoom(scale() * 1.2);
$('zoom-out').onclick = () => setZoom(scale() / 1.2);
zoomLabel.onclick = () => setZoom(scale(), true);
$('compile').onclick = () => vscode.postMessage({ type: 'compile' });
$('export').onclick = () => vscode.postMessage({ type: 'export' });
statusEl.onclick = () => vscode.postMessage({ type: 'showLog' });
problemsBtn.onclick = () => vscode.postMessage({ type: 'problems' });
overleafBtn.onclick = () => vscode.postMessage({ type: 'overleafSync' });
installBtn.onclick = () => vscode.postMessage({ type: 'installEngine' });

viewer.addEventListener('scroll', () => { scheduleRender(); updatePageInfo(); }, { passive: true });
viewer.addEventListener('wheel', e => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  setZoom(scale() * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
}, { passive: false });
window.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(scale() * 1.2); }
  else if (e.key === '-') { e.preventDefault(); setZoom(scale() / 1.2); }
  else if (e.key === '0') { e.preventDefault(); setZoom(1, true); }
});
let resizeTimer: number | undefined;
new ResizeObserver(() => {
  if (!fit) return;
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => layout(), 60);
}).observe(viewer);

// Double-click (or Ctrl/Cmd+click) a spot in the PDF to jump to its source.
function inverse(e: MouseEvent) {
  const pageEl = (e.target as HTMLElement).closest('.page') as HTMLElement | null;
  if (!pageEl) return;
  const r = pageEl.getBoundingClientRect(), s = scale();
  vscode.postMessage({ type: 'inverse', page: +pageEl.dataset.page!, x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s });
}
pagesEl.addEventListener('dblclick', e => { if (!picking) { window.getSelection()?.removeAllRanges(); inverse(e); } });
pagesEl.addEventListener('click', e => {
  if (picking) { pickAt(e); return; }
  if (e.ctrlKey || e.metaKey) inverse(e);
});

window.addEventListener('message', ev => {
  const m = ev.data;
  switch (m.type) {
    case 'pdf': {
      const d = m.data;
      const bytes = d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(Object.values(d ?? {}) as number[]);
      if (bytes.byteLength) loadPdf(bytes); else setStatus('error', 'Received an empty PDF');
      break;
    }
    case 'status': setStatus(m.state, m.text, m.errors, m.warnings); break;
    case 'highlight': highlight(m); break;
    case 'config': document.body.classList.toggle('invert', !!m.invertDark); break;
    case 'overleaf': setOverleaf(m.badge); break;
    case 'comments': setComments(m.enabled, m.items); break;
    case 'commentDraft': showDraft(m); break;
  }
});

// ----- review comments: pins on the pages + the review rail -----
interface Rect { page: number; x: number; y: number; w: number; h: number }
interface Reply { id: string; author: string; body: string; created: number }
interface Comment { id: string; author: string; body: string; created: number; resolved: boolean; replies: Reply[]; where: string; snippet: string; rect?: Rect }
interface Draft { file: string; line: number; where: string; snippet: string; rect?: Rect }

const rail = $('rail'), cards = $('cards'), commentsBtn = $('comments-btn'), commentsCount = $('comments-count');
const showResolved = $<HTMLInputElement>('show-resolved');
let comments: Comment[] = [];
let draft: Draft | undefined;
let picking = false;
let active: string | undefined;
let replyOpen: string | undefined;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const initials = (n: string) => n.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
const hue = (n: string) => [...n].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
function ago(ms: number) {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(ms).toLocaleDateString();
}
/** Shows or hides the rail. `remember` = false hides it without changing whether it reopens next time. */
function railOpen(open: boolean, remember = true) {
  rail.classList.toggle('hidden', !open);
  document.body.classList.toggle('rail-open', open);
  commentsBtn.classList.toggle('on', open);
  if (remember) vscode.setState({ ...(vscode.getState() ?? {}), rail: open });
  if (fit) layout();
}

function setComments(enabled: boolean, items: Comment[]) {
  commentsBtn.classList.toggle('hidden', !enabled);
  if (!enabled) { railOpen(false, false); comments = []; drawMarkers(); return; }
  comments = items;
  const open = items.filter(c => !c.resolved).length;
  commentsCount.textContent = open ? String(open) : '';
  if (rail.classList.contains('hidden') && (vscode.getState()?.rail ?? false)) railOpen(true);
  renderCards();
  drawMarkers();
}

function visibleComments() {
  return comments
    .filter(c => showResolved.checked || !c.resolved)
    .sort((a, b) => (a.rect?.page ?? 1e9) - (b.rect?.page ?? 1e9) || (a.rect?.y ?? 0) - (b.rect?.y ?? 0));
}

function drawMarkers() {
  document.querySelectorAll('.cm, .cm-pin').forEach(e => e.remove());
  const s = scale();
  const mark = (id: string, r: Rect, cls: string, label?: string) => {
    const slot = slots[r.page - 1];
    if (!slot) return;
    const box = el('div', 'cm ' + cls);
    Object.assign(box.style, { left: r.x * s - 2 + 'px', top: r.y * s - 1 + 'px', width: r.w * s + 4 + 'px', height: r.h * s + 2 + 'px' });
    box.dataset.id = id;
    slot.el.appendChild(box);
    if (label === undefined) return;
    const pin = el('button', 'cm-pin ' + cls, label);
    pin.style.top = r.y * s - 2 + 'px';
    pin.dataset.id = id;
    pin.title = 'Show comment';
    pin.onclick = ev => { ev.stopPropagation(); focusComment(id, true); };
    slot.el.appendChild(pin);
  };
  for (const c of visibleComments()) if (c.rect) mark(c.id, c.rect, (c.resolved ? 'resolved' : '') + (c.id === active ? ' active' : ''), String(1 + c.replies.length));
  if (draft?.rect) mark('draft', draft.rect, 'draft');
}

function focusComment(id: string, scrollCard: boolean) {
  active = id;
  railOpen(true);
  renderCards();
  drawMarkers();
  const c = comments.find(x => x.id === id);
  const slot = c?.rect && slots[c.rect.page - 1];
  if (c?.rect && slot) {
    const y = slot.el.offsetTop + c.rect.y * scale();
    if (y < viewer.scrollTop + 30 || y > viewer.scrollTop + viewer.clientHeight - 30) viewer.scrollTo({ top: y - viewer.clientHeight / 3, behavior: 'smooth' });
  }
  if (scrollCard) cards.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Unsent text of open composers, by key ('draft' or the thread id). renderCards() rebuilds the rail on every update
// (each recompile sends one), so typed text and the caret must survive a rebuild.
const unsent = new Map<string, string>();

function composer(key: string, placeholder: string, submitLabel: string, onSubmit: (body: string) => void, onCancel: () => void) {
  const wrap = el('div', 'composer');
  const ta = el('textarea');
  ta.placeholder = placeholder;
  ta.rows = 3;
  ta.dataset.key = key;
  ta.value = unsent.get(key) ?? '';
  const row = el('div', 'row');
  const cancel = el('button', 'ghost', 'Cancel');
  const ok = el('button', 'primary', submitLabel);
  ok.disabled = !ta.value.trim();
  ta.oninput = () => { unsent.set(key, ta.value); ok.disabled = !ta.value.trim(); };
  const submit = () => { if (ta.value.trim()) { unsent.delete(key); onSubmit(ta.value.trim()); } };
  const close = () => { unsent.delete(key); onCancel(); };
  ta.onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
  ok.onclick = submit;
  cancel.onclick = close;
  row.append(el('span', 'hint', 'Ctrl+Enter'), el('span', 'grow'), cancel, ok);
  wrap.append(ta, row);
  if (!unsent.has(key)) { unsent.set(key, ''); setTimeout(() => ta.focus(), 0); }   // newly opened: focus it
  return wrap;
}

function header(author: string, created: number, extra?: HTMLElement) {
  const h = el('div', 'who');
  const av = el('span', 'avatar', initials(author));
  av.style.background = `hsl(${hue(author)} 45% 45%)`;
  h.append(av, el('b', '', author), el('span', 'when', ago(created)));
  if (extra) h.append(el('span', 'grow'), extra);
  return h;
}

function renderCards() {
  // Keep focus and caret in a composer across the rebuild.
  const focused = document.activeElement instanceof HTMLTextAreaElement && cards.contains(document.activeElement) ? document.activeElement : undefined;
  const keep = focused && { key: focused.dataset.key, a: focused.selectionStart, b: focused.selectionEnd, scroll: cards.scrollTop };
  renderCardsNow();
  if (keep?.key) {
    const ta = cards.querySelector<HTMLTextAreaElement>(`textarea[data-key="${keep.key}"]`);
    if (ta) { ta.focus(); ta.setSelectionRange(keep.a, keep.b); cards.scrollTop = keep.scroll; }
  }
}

function renderCardsNow() {
  cards.replaceChildren();
  if (draft) {
    const d = draft;
    const card = el('div', 'card draft');
    const loc = el('div', 'where');
    loc.append(el('span', 'loc', d.where), el('q', '', d.snippet));
    card.append(loc, composer('draft', 'Comment on this passage…', 'Comment', body => {
      vscode.postMessage({ type: 'commentAdd', file: d.file, line: d.line, body });
      draft = undefined; renderCards(); drawMarkers();
    }, () => { draft = undefined; renderCards(); drawMarkers(); }));
    cards.append(card);
  }
  const list = visibleComments();
  if (!list.length && !draft) {
    const e = el('div', 'none');
    e.append(el('p', '', 'No comments yet.'), el('p', 'hint', 'Click “+ Comment”, then a spot in the PDF — or select text in the editor and run “LiveTex: Add Comment”.'));
    cards.append(e);
  }
  for (const c of list) {
    const card = el('div', 'card' + (c.resolved ? ' resolved' : '') + (c.id === active ? ' active' : ''));
    card.dataset.id = c.id;
    const loc = el('div', 'where');
    const locBtn = el('button', 'loc', c.where);
    locBtn.title = 'Show in source';
    locBtn.onclick = ev => { ev.stopPropagation(); vscode.postMessage({ type: 'commentReveal', id: c.id }); };
    loc.append(locBtn, el('q', '', c.snippet));
    const menu = el('span', 'acts');
    const resolve = el('button', 'icon', c.resolved ? '↺' : '✓');
    resolve.title = c.resolved ? 'Reopen' : 'Resolve';
    resolve.onclick = ev => { ev.stopPropagation(); vscode.postMessage({ type: 'commentResolve', id: c.id, resolved: !c.resolved }); };
    const del = el('button', 'icon', '🗑');
    del.title = 'Delete thread';
    // Two clicks: the first arms the button ("Delete?"), a second within 3 s deletes the thread.
    del.onclick = ev => {
      ev.stopPropagation();
      if (del.classList.contains('armed')) { vscode.postMessage({ type: 'commentDelete', id: c.id }); return; }
      del.classList.add('armed');
      del.textContent = 'Delete?';
      del.title = 'Click again to delete this thread';
      setTimeout(() => { del.classList.remove('armed'); del.textContent = '🗑'; del.title = 'Delete thread'; }, 3000);
    };
    menu.append(resolve, del);
    card.append(loc, header(c.author, c.created, menu), el('div', 'body', c.body));
    for (const r of c.replies) {
      const rp = el('div', 'reply');
      rp.append(header(r.author, r.created), el('div', 'body', r.body));
      card.append(rp);
    }
    if (!c.resolved) {
      if (replyOpen === c.id) {
        card.append(composer(c.id, 'Reply…', 'Reply', body => { vscode.postMessage({ type: 'commentReply', id: c.id, body }); replyOpen = undefined; },
          () => { replyOpen = undefined; renderCards(); }));
      } else {
        const rb = el('button', 'reply-btn', 'Reply');
        rb.onclick = ev => { ev.stopPropagation(); replyOpen = c.id; active = c.id; renderCards(); };
        card.append(rb);
      }
    }
    card.onclick = () => focusComment(c.id, false);
    card.onmouseenter = () => document.querySelectorAll(`.cm[data-id="${c.id}"]`).forEach(m => m.classList.add('hover'));
    card.onmouseleave = () => document.querySelectorAll('.cm.hover').forEach(m => m.classList.remove('hover'));
    cards.append(card);
  }
}

function setPicking(on: boolean) {
  picking = on;
  document.body.classList.toggle('picking', on);
  $('add-comment').classList.toggle('on', on);
}
function pickAt(e: MouseEvent) {
  const pageEl = (e.target as HTMLElement).closest('.page') as HTMLElement | null;
  setPicking(false);
  if (!pageEl) return;
  const r = pageEl.getBoundingClientRect(), s = scale();
  vscode.postMessage({ type: 'commentAt', page: +pageEl.dataset.page!, x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s });
}
function showDraft(d: Draft) {
  draft = d;
  unsent.delete('draft');
  active = undefined;
  railOpen(true);
  renderCards();
  drawMarkers();
  cards.scrollTop = 0;
}

commentsBtn.onclick = () => railOpen(rail.classList.contains('hidden'));
$('add-comment').onclick = () => setPicking(!picking);
showResolved.onchange = () => { renderCards(); drawMarkers(); };
window.addEventListener('keydown', e => { if (e.key === 'Escape' && picking) setPicking(false); });

vscode.setState({ ...(vscode.getState() ?? {}), zoom, fit, root: cfg.root });
vscode.postMessage({ type: 'ready' });
