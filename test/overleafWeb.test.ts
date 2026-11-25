import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { AddressInfo } from 'net';
import {
  decodePayload, decodeUtf8, docPaths, encodePayload, OverleafAuthError, OverleafWeb, parseCookieInput, parseFrame,
  readMeta, webProjectFor,
} from '../src/overleafWeb';

const PID = '0123456789abcdef01234567';
const DOC = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const enc = (s: string) => Buffer.from(s, 'utf8').toString('latin1');   // what Overleaf's encodeForWebsockets does

// ---------- a fake overleaf.com (web + real-time) ----------
const seen = { posts: [] as { path: string; csrf?: string; body: any }[], ops: [] as any[], heartbeats: 0, closed: false };
let queue: string[] = [];
let waiting: http.ServerResponse | undefined;
const push = (frame: string) => {
  queue.push(frame);
  if (waiting) { const w = waiting; waiting = undefined; flush(w); }
};
const flush = (res: http.ServerResponse) => { const q = queue; queue = []; res.end(encodePayload(q)); };
let server: http.Server;
let base = '';

const authed = (req: http.IncomingMessage) => /overleaf_session2=good\b/.test(req.headers.cookie ?? '');

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      // real-time
      if (url.pathname === '/socket.io/1/') {
        if (url.searchParams.get('projectId') !== PID) { res.statusCode = 400; return res.end(); }
        res.setHeader('set-cookie', 'GCLB=sticky; Path=/; HttpOnly');
        return res.end('sid1:60:60:websocket,xhr-polling');
      }
      if (url.pathname === '/socket.io/1/xhr-polling/sid1') {
        if (!/GCLB=sticky/.test(req.headers.cookie ?? '')) { res.statusCode = 400; return res.end('no stickiness cookie'); }
        if (req.method === 'GET') {
          if (queue.length) return flush(res);
          waiting = res;
          return;
        }
        for (const f of decodePayload(body)) {
          const fr = parseFrame(f);
          if (fr.type === 2) seen.heartbeats++;
          if (fr.type === 0) seen.closed = true;
          if (fr.type !== 5) continue;
          const ev = JSON.parse(fr.data);
          if (ev.name === 'joinDoc') {
            push(`6:::${fr.id}+` + JSON.stringify([null, [enc('Zażółć \\section{Intro}'), enc('The Gaussian integral is a very impotant thingy')], 7, [],
              { comments: [{ id: 'c1', op: { c: enc('impotant'), p: 50, t: 'ffffffffffffffffffffffff' } }] }, 'sharejs-text-ot', {}]));
          } else if (ev.name === 'applyOtUpdate') {
            seen.ops.push(ev.args);
            push(`6:::${fr.id}+[]`);
          }
        }
        return res.end('1');
      }
      // web
      if (!authed(req)) { res.statusCode = 302; res.setHeader('location', '/login?redir=x'); return res.end(); }
      if (url.pathname === `/project/${PID}` && req.method === 'GET') {
        return res.end(`<html><head><meta name="ol-csrfToken" content="tok&amp;en"><meta name="ol-wsUrl" content="/socket.io">
          <meta name="ol-user_id" content="u1"><meta name="ol-foo" data-type="json" content="{&quot;a&quot;:1}"></head></html>`);
      }
      if (url.pathname === `/project/${PID}/threads`) {
        return res.end(JSON.stringify({ ffffffffffffffffffffffff: { messages: [{ id: 'm1', content: 'Typo', timestamp: 1, user: { first_name: 'Ada', last_name: 'L' } }] } }));
      }
      if (url.pathname === `/project/${PID}/ranges`) return res.end(JSON.stringify([{ id: DOC, ranges: { comments: [] } }]));
      if (req.method !== 'GET') {
        seen.posts.push({ path: url.pathname, csrf: req.headers['x-csrf-token'] as string, body: body ? JSON.parse(body) : undefined });
        if (req.headers['x-csrf-token'] !== 'tok&en') { res.statusCode = 403; return res.end(); }
        return res.end();
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { waiting?.end(); server.close(); });

// ---------- pure helpers ----------

test('cookie input: whole header, name=value, or a bare session value', () => {
  assert.deepEqual([...parseCookieInput('Cookie: overleaf_session2=abc; GCLB=x')], [['overleaf_session2', 'abc'], ['GCLB', 'x']]);
  assert.deepEqual([...parseCookieInput(' s%3Aabc.def ')], [['overleaf_session2', 's%3Aabc.def']]);
  assert.equal(parseCookieInput('').size, 0);
});

test('readMeta unescapes HTML and parses JSON metas', () => {
  const html = '<meta name="ol-csrfToken" content="a&amp;b&#x27;c"><meta name="ol-x" data-type="json" content="[1,&quot;two&quot;]">';
  assert.equal(readMeta(html, 'ol-csrfToken'), "a&b'c");
  assert.deepEqual(readMeta(html, 'ol-x'), [1, 'two']);
  assert.equal(readMeta(html, 'ol-missing'), undefined);
});

test('socket.io 0.9 payload framing round-trips, including non-ASCII', () => {
  const frames = ['5:1+::{"name":"a","args":["żółw"]}', '2::', '6:::1+[null]'];
  assert.deepEqual(decodePayload(encodePayload(frames)), frames);
  assert.deepEqual(decodePayload('1::'), ['1::']);
  assert.deepEqual(decodePayload(''), []);
  assert.deepEqual(parseFrame('5:7+::{"x":1}'), { type: 5, id: '7', ack: true, data: '{"x":1}' });
  assert.deepEqual(parseFrame('6:::12+[1]'), { type: 6, id: undefined, ack: false, data: '12+[1]' });
});

test('decodeUtf8 undoes Overleaf\'s websocket encoding', () => {
  assert.equal(decodeUtf8(enc('Zażółć gęślą 😀')), 'Zażółć gęślą 😀');
});

test('docPaths maps doc ids to project paths', () => {
  const m = docPaths([{ name: 'rootFolder', docs: [{ _id: 'd1', name: 'main.tex' }], folders: [{ name: 'chapters', docs: [{ _id: 'd2', name: 'intro.tex' }] }] }]);
  assert.deepEqual([...m], [['d1', 'main.tex'], ['d2', 'chapters/intro.tex']]);
});

test('webProjectFor: overleaf.com and self-hosted git remotes', () => {
  assert.deepEqual(webProjectFor(`https://git.overleaf.com/${PID}`), { base: 'https://www.overleaf.com', projectId: PID });
  assert.deepEqual(webProjectFor(`https://latex.example.org/git/${PID}`), { base: 'https://latex.example.org', projectId: PID });
  assert.equal(webProjectFor('https://github.com/a/b'), undefined);
});

// ---------- against the fake server ----------

test('web: a bad session is reported as an auth error, not a crash', async () => {
  await assert.rejects(new OverleafWeb(base, PID, 'nope').open(), OverleafAuthError);
});

test('web: reads threads and ranges, and writes with the CSRF token', async () => {
  const web = new OverleafWeb(base, PID, 'overleaf_session2=good');
  assert.deepEqual(await web.open(), { csrfToken: 'tok&en', wsUrl: `${base}/socket.io`, userId: 'u1' });
  const threads = await web.threads();
  assert.equal(threads.ffffffffffffffffffffffff.messages[0].content, 'Typo');
  assert.deepEqual(await web.ranges(), [{ id: DOC, ranges: { comments: [] } }]);
  await web.postMessage('ffffffffffffffffffffffff', 'Reply from LiveTex');
  await web.resolve(DOC, 'ffffffffffffffffffffffff');
  assert.deepEqual(seen.posts.slice(-2).map(p => [p.path, p.csrf, p.body]), [
    [`/project/${PID}/thread/ffffffffffffffffffffffff/messages`, 'tok&en', { content: 'Reply from LiveTex' }],
    [`/project/${PID}/doc/${DOC}/thread/ffffffffffffffffffffffff/resolve`, 'tok&en', {}],
  ]);
});

test('real-time: joins the project, answers heartbeats, reads a doc and adds a comment anchor', async () => {
  const web = new OverleafWeb(base, PID, 'overleaf_session2=good');
  const rt = await web.realtime();
  queue = ['1::', '2::', `5:::${JSON.stringify({ name: 'joinProjectResponse', args: [{ project: { rootFolder: [{ name: 'rootFolder', docs: [{ _id: DOC, name: 'main.tex' }] }] } }] })}`];
  const joined = await rt.connect();
  assert.deepEqual([...docPaths(joined.project.rootFolder)], [[DOC, 'main.tex']]);
  const doc = await rt.joinDoc(DOC);
  assert.equal(doc.lines[0], 'Zażółć \\section{Intro}', 'lines are decoded from UTF-8');
  assert.equal(doc.version, 7);
  assert.equal(doc.comments[0].op.c, 'impotant');
  await rt.addCommentRange(DOC, doc.version, 3, 'żółć', '0000000000000000000000aa');
  assert.deepEqual(seen.ops.at(-1), [DOC, { doc: DOC, op: [{ c: 'żółć', p: 3, t: '0000000000000000000000aa' }], v: 7 }]);
  assert.ok(seen.heartbeats >= 1, 'heartbeat answered');
  const t0 = Date.now();
  await rt.close();
  assert.ok(Date.now() - t0 < 2000, 'close does not wait for the long-poll');
  assert.ok(seen.closed);
});
