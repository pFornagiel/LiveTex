import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { findChromium } from '../src/browserSignIn';

test('findChromium: first installed browser on PATH (Linux)', () => {
  const env = { PATH: ['/opt/x', '/usr/bin'].join(path.delimiter) };
  const have = new Set([path.join('/usr/bin', 'brave'), path.join('/usr/bin', 'chromium')]);
  assert.equal(findChromium(env, 'linux', p => have.has(String(p))), path.join('/usr/bin', 'chromium'));
  assert.equal(findChromium(env, 'linux', () => false), undefined);
});

test('findChromium: Windows and macOS install locations', () => {
  const win = findChromium({ PROGRAMFILES: 'C:\\Program Files' }, 'win32', p => /msedge\.exe$/.test(String(p)));
  assert.match(win!, /Microsoft.Edge.Application.msedge\.exe$/);
  const mac = findChromium({}, 'darwin', p => String(p).startsWith('/Applications/Google Chrome.app'));
  assert.equal(mac, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
});
