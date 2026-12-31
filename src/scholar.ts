import { closing, entryKeys } from './citations';

export interface ScholarLink { start: number; end: number; url: string }

/** A Google Scholar lookup for every bibliography entry with a title, placed on the title. */
export function scholarLinks(bib: string): ScholarLink[] {
  return entryKeys(bib).flatMap(({ end }) => {
    const fields = entryFields(bib, end);
    const title = fields.get('title');
    const words = title && plainText(title.value);
    if (!words) return [];
    const author = firstAuthor(fields.get('author')?.value ?? '');
    // Unlike a search, a lookup goes to the one matching document when Scholar has it.
    const url = `https://scholar.google.com/scholar_lookup?title=${encodeURIComponent(words)}${author && `&author=${encodeURIComponent(author)}`}`;
    return [{ start: title.start, end: title.start + title.value.length, url }];
  });
}

/** The `name = {value}` and `name = "value"` fields after an entry's key; numbers and @string names are skipped. */
function entryFields(text: string, pos: number): Map<string, { value: string; start: number }> {
  const fields = new Map<string, { value: string; start: number }>();
  const next = /[\s,]*([A-Za-z][\w:+-]*)\s*=\s*/y;
  for (;;) {
    next.lastIndex = pos;
    const m = next.exec(text);
    if (!m) return fields;
    pos = next.lastIndex;
    if (text[pos] === '{' || text[pos] === '"') {
      const end = closing(text, pos);
      const raw = text.slice(pos + 1, end);
      if (end < 0 || /\n[ \t]*@/.test(raw)) return fields; // unclosed: it runs into the next entry
      const value = raw.trim();
      fields.set(m[1].toLowerCase(), { value, start: pos + 1 + raw.indexOf(value) });
      pos = end + 1;
    }
    while (pos < text.length && !/[,})]/.test(text[pos])) pos++; // a bare value, or the rest of a `#` concatenation
  }
}

/** The first author's family name, or the whole name of an organisation in braces. */
function firstAuthor(authors: string): string {
  authors = authors.trim();
  const end = authors[0] === '{' ? closing(authors, 0) : -1;
  if (end > 0 && /^(\s+and\s|$)/.test(authors.slice(end + 1))) return plainText(authors.slice(1, end));
  const name = plainText(authors.split(/\s+and\s+/)[0]);
  return name.includes(',') ? name.split(',')[0].trim() : name.split(' ').pop() ?? '';
}

const ACCENTS: Record<string, string> = {
  '`': '\u0300', "'": '\u0301', '^': '\u0302', '~': '\u0303', '=': '\u0304', u: '\u0306', '.': '\u0307', '"': '\u0308',
  r: '\u030a', H: '\u030b', v: '\u030c', d: '\u0323', c: '\u0327', k: '\u0328',
};
const LETTERS: Record<string, string> = { ss: 'ß', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', aa: 'å', AA: 'Å', i: 'i', j: 'j' };

/** LaTeX markup reduced to the words a search engine understands. */
function plainText(tex: string): string {
  return tex
    .replace(/\\(?:([`'^~=."])\s*|([uvHcdkr])(?:\s+|(?=\{)))(?:\{\s*\\?([A-Za-z])\s*\}|\\?([A-Za-z]))/g,
      (_, mark, letter, braced, bare) => (braced ?? bare) + ACCENTS[mark ?? letter])
    .replace(/\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])(?![A-Za-z])\s*/g, (_, l) => LETTERS[l])
    .replace(/\\((?:La|Xe|Lua|Bib|pdf)*TeX)(?![A-Za-z])/g, '$1')
    .replace(/\\[A-Za-z]+\*?\s*/g, '')
    .replace(/\\([^A-Za-z])/g, '$1')
    .replace(/[{}$]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/[~\s]+/g, ' ')
    .trim()
    .normalize('NFC');
}
