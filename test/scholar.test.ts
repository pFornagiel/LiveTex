import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { scholarLinks } from '../src/scholar';

const links = (bib: string) => scholarLinks(bib).map(l => [bib.slice(l.start, l.end), ...new URL(l.url).searchParams.values()]);

test('a lookup by title and first author sits on the title', () => {
  assert.deepEqual(links('@book{k,\n  author = {Donald E. Knuth and Someone Else},\n  title     = {The {\\TeX}book},\n  year = 1984\n}'),
    [['The {\\TeX}book', 'The TeXbook', 'Knuth']]);
  assert.deepEqual(links('@misc(a, booktitle={Not me}, month = jan # "~1", TITLE = "On {"}Quotes{"} \\& more", author="G{\\"o}del, Kurt")'),
    [['On {"}Quotes{"} \\& more', 'On "Quotes" & more', 'Gödel']]);
});

test('LaTeX markup becomes plain words', () => {
  assert.deepEqual(links("@a{b, title={\\emph{Caf\\'e} --- na\\\"{\\i}ve $x$~\\L{}\\'od\\'z}, author={{Research and Development Group}}}"),
    [["\\emph{Caf\\'e} --- na\\\"{\\i}ve $x$~\\L{}\\'od\\'z", 'Café - naïve x Łódź', 'Research and Development Group']]);
  assert.deepEqual(links('@a{b, title={T}, author={{\\v{C}}ech, Eduard and X}}'), [['T', 'T', 'Čech']]);
});

test('no link without a usable title, and a half-typed entry does not disturb the next', () => {
  assert.deepEqual(links('@a{b, author={X}}\n@c{d, title={}}\n@string{title = {no}}\n@e{f, title={open\n@g{h, title={Fine}}'), [['Fine', 'Fine']]);
});
