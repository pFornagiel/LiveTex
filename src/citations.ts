import * as path from 'path';

/** One citation key in a file: where it is defined (`@book{key,`, `\bibitem{key}`) or used (`\cite{key}`, `crossref = {key}`). */
export interface KeyRef { key: string; start: number; end: number; def: boolean }

const BIB = /\.bib$/i;
export const CITATION_FILE = /\.(tex|ltx|latex|sty|cls|bib|bbl)$/i;
const KEY = /^[^\s,{}\\%#"~=]+$/;

export const isValidKey = (key: string) => KEY.test(key);

/** Every citation key in `text`, in document order. Definitions may be empty while the user is retyping them. */
export function parseKeys(file: string, text: string): KeyRef[] {
  return BIB.test(file) ? parseBib(text) : parseTex(text);
}

/** The key of every bibliography entry. */
export function entryKeys(text: string): KeyRef[] {
  const out: KeyRef[] = [];
  for (const m of text.matchAll(/(^|\})([ \t]*@[ \t]*([A-Za-z]+)\s*[{(]\s*)([^\s,{}\\%#"~=]*)(?=\s*[,})])/gm)) {
    if (/^(comment|string|preamble)$/i.test(m[3])) continue;
    const start = m.index + m[1].length + m[2].length;
    out.push({ key: m[4], start, end: start + m[4].length, def: true });
  }
  return out;
}

function parseBib(text: string): KeyRef[] {
  const out = entryKeys(text);
  // biblatex `ids` are aliases, so they define keys; the other fields point at entries.
  for (const m of text.matchAll(/(^|,)(\s*(crossref|xref|xdata|related|entryset|ids)\s*=\s*[{"])([^{}"]*)[}"]/gim)) {
    out.push(...splitKeys(m[4], m.index + m[1].length + m[2].length, m[3].toLowerCase() === 'ids'));
  }
  return out.sort((a, b) => a.start - b.start);
}

function parseTex(source: string): KeyRef[] {
  const text = maskTex(source);
  const out: KeyRef[] = [];
  for (const m of text.matchAll(/\\([A-Za-z]+)\*?/g)) {
    const name = m[1];
    const def = name === 'bibitem';
    if (!def && (!/cite[a-z]*$/i.test(name) || /^(set|Declare)|^(bibcite|newcites)$|cite(style|text|reset|index|command|delim|setup)$/i.test(name))) continue;
    let pos = m.index + m[0].length;
    if (/volcites?$/i.test(name)) { // \volcite[pre]{volume}[pages]{key}
      const volume = nextGroup(text, pos);
      if (!volume) continue;
      pos = volume.end + 1;
    }
    // \cites[..]{a}[..]{b} takes any number of groups; for everything else only the first one holds keys.
    const many = /cites$/i.test(name) && !/volcites$/i.test(name);
    for (let g = nextGroup(text, pos); g; g = many ? nextGroup(text, g.end + 1) : undefined) {
      const body = text.slice(g.start, g.end);
      if (def) {
        const lead = /^\s*/.exec(body)![0].length;
        out.push({ key: body.trim(), start: g.start + lead, end: g.start + lead + body.trim().length, def });
      } else out.push(...splitKeys(body, g.start, false));
    }
  }
  return out;
}

function splitKeys(list: string, offset: number, def: boolean): KeyRef[] {
  return [...list.matchAll(/[^,]+/g)].flatMap(m => {
    const key = m[0].trim();
    const start = offset + m.index + m[0].indexOf(key);
    return isValidKey(key) && key !== '*' ? [{ key, start, end: start + key.length, def }] : [];
  });
}

/** The next `{...}` after `pos`, skipping whitespace and `[...]` arguments. */
function nextGroup(text: string, pos: number): { start: number; end: number } | undefined {
  for (;;) {
    while (/\s/.test(text[pos] ?? '')) pos++;
    const open = text[pos];
    if (open !== '[' && open !== '{') return undefined;
    const end = closing(text, pos);
    if (end < 0) return undefined;
    if (open === '{') return { start: pos + 1, end };
    pos = end + 1;
  }
}

/** The end of the `[`, `{` or `"` group opened at `open`, or -1. */
export function closing(text: string, open: number): number {
  const close = { '[': ']', '"': '"' }[text[open]] ?? '}';
  let depth = 0;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (!depth && c === close) return i;
    else if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return -1;
  }
  return -1;
}

/** Blanks comments and verbatim text, keeping every offset. */
function maskTex(text: string): string {
  const blank = (s: string) => s.replace(/[^\r\n]/g, ' ');
  return text.replace(
    /\\begin\{(verbatim\*?|Verbatim|lstlisting|minted|comment)\}[\s\S]*?\\end\{\1\}|\\verb\*?([^A-Za-z\s*])[^\r\n]*?\2|\\[^\r\n]|%[^\r\n]*/g,
    s => (s[0] === '%' || s.length > 2 ? blank(s) : s)); // two characters: an escape such as \%
}

export type ReadFile = (file: string) => string | undefined;

/** The files a document is made of: the root, everything it inputs, local packages, and its bibliographies. */
export function projectFiles(root: string, read: ReadFile): Set<string> {
  const files = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    const text = read(file);
    if (text === undefined) return;
    files.add(file);
    if (BIB.test(file)) return;
    const add = (name: string, ext: string, dir = '') => {
      name = name.trim();
      if (!name || /[\\#]/.test(name)) return;
      // TeX resolves against the root's folder; subfiles and \subimport against the including file.
      for (const base of new Set([path.dirname(root), path.dirname(file)])) {
        const p = path.resolve(base, dir, name);
        for (const candidate of p.toLowerCase().endsWith(ext) ? [p] : [p + ext, p]) {
          if (!CITATION_FILE.test(candidate) || read(candidate) === undefined) continue;
          visit(candidate);
          return;
        }
      }
    };
    const masked = maskTex(text);
    for (const m of masked.matchAll(/\\(input|include|subfile|subfileinclude|(?:sub)?(?:import|includefrom|inputfrom)\*?|bibliography|addbibresource|addglobalbib|addsectionbib|usepackage|RequirePackage|documentclass|LoadClass)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}(?:\s*\{([^{}]*)\})?/g)) {
      const [, cmd, arg, second] = m;
      if (/import|from/.test(cmd)) add(second ?? '', '.tex', arg.trim());
      else if (cmd === 'bibliography') for (const b of arg.split(',')) add(b, '.bib');
      else if (/bib/.test(cmd)) add(arg, '.bib');
      else if (/package/i.test(cmd)) for (const p of arg.split(',')) add(p, '.sty');
      else if (/class/i.test(cmd)) add(arg, '.cls');
      else add(arg, '.tex');
    }
  };
  visit(root);
  return files;
}

/** The definition whose key a single edit changed, if the edit changed nothing else. */
export function editedDefinition(before: KeyRef[], after: KeyRef[], changes: readonly { rangeOffset: number; rangeLength: number }[]): number {
  if (changes.length !== 1 || before.length !== after.length) return -1;
  const { rangeOffset: from, rangeLength } = changes[0];
  const i = before.findIndex(d => d.start <= from && from + rangeLength <= d.end);
  return i >= 0 && after[i].start === before[i].start ? i : -1;
}
