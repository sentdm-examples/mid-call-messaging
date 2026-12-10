import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { createBillToken, LINK_KINDS } from '../src/links';
import { installProcessHandlers } from '../src/main';
import { CONTENT_SECURITY_POLICY, resolveStatic, type RunningServer, startServer, UI_DIR } from '../src/server';
import { MAX_BODY_BYTES } from '../src/api';
import { ELENA, TOM } from './helpers';
import { ADMIN_PASSWORD, messageEvent, recordCall, WEBHOOK_SECRET, webHarness } from './web-helpers';
import { signedHeaders } from '../scripts/sign';

const running: RunningServer[] = [];
const scratch: string[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(env: Record<string, string> = {}, options: { trustProxy?: boolean | number | string; uiDir?: string } = {}) {
  const h = await webHarness(env);
  const server = await startServer({ api: h.api, host: '127.0.0.1', port: 0, trustProxy: options.trustProxy ?? h.config.trustProxy, ...(options.uiDir && { uiDir: options.uiDir }), closeGraceMs: 200 });
  running.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  return { h, server, url };
}

/** Sends a request line as written, so that a path is not tidied up by a client library. */
async function rawGet(port: number, target: string): Promise<{ status: number; head: string; body: string }> {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  const chunks: Buffer[] = [];
  for await (const chunk of socket) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  const [head = '', ...rest] = text.split('\r\n\r\n');
  return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), head, body: rest.join('\r\n\r\n') };
}

describe('static files', () => {
  test('the pages, the style sheet and the scripts are served with the right content types', async () => {
    const { url } = await serve();
    const expectations: [string, RegExp][] = [
      ['/', /^text\/html; charset=utf-8$/],
      ['/login', /^text\/html; charset=utf-8$/],
      ['/css/app.css', /^text\/css; charset=utf-8$/],
      ['/js/dashboard.js', /^text\/javascript; charset=utf-8$/],
      ['/fonts/inter-latin-wght-normal.woff2', /^font\/woff2$/],
      ['/vendor/sent-voice-client/sent-voice-client.js', /^text\/javascript/],
    ];
    for (const [path, type] of expectations) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type') ?? '', type, path);
      await response.arrayBuffer();
    }
    assert.match(await (await fetch(`${url}/`)).text(), /Brightline Fiber/);
  });

  test('the service worker of the voice client is served at /sw.js', async () => {
    const { url } = await serve();
    const response = await fetch(`${url}/sw.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /javascript/);
    assert.match(await response.text(), /addEventListener\('push'/);
  });

  test('every page and file carries the security headers, and an API answer does too', async () => {
    const { url } = await serve();
    for (const path of ['/', '/login', '/css/app.css', '/missing.js', '/healthz', '/api/admin/summary']) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY, path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(response.headers.get('x-frame-options'), 'DENY', path);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer', path);
      await response.arrayBuffer();
    }
  });

  test('HSTS is absent on plain loopback http and present when the request came over https through a trusted proxy', async () => {
    const plain = await serve();
    const none = await fetch(`${plain.url}/`);
    assert.equal(none.headers.get('strict-transport-security'), null);
    await none.arrayBuffer();
    const proxied = await serve({}, { trustProxy: 1 });
    const secure = await fetch(`${proxied.url}/`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.match(secure.headers.get('strict-transport-security') ?? '', /^max-age=\d{7,}/);
    await secure.arrayBuffer();
    const spoofed = await fetch(`${plain.url}/`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(spoofed.headers.get('strict-transport-security'), null, 'a proxy header is ignored when no proxy is trusted');
    await spoofed.arrayBuffer();
  });

  test('pages are not cached without revalidation and an unchanged file answers 304', async () => {
    const { url } = await serve();
    const first = await fetch(`${url}/css/app.css`);
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    const etag = first.headers.get('etag');
    assert.ok(etag);
    await first.arrayBuffer();
    const again = await fetch(`${url}/css/app.css`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
    const api = await fetch(`${url}/healthz`);
    assert.equal(api.headers.get('cache-control'), 'no-store');
    await api.arrayBuffer();
  });

  test('HEAD sends the headers and no body, and other methods on a static path are 405', async () => {
    const { url } = await serve();
    const head = await fetch(`${url}/css/app.css`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get('content-length')) > 1000);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const post = await fetch(`${url}/css/app.css`, { method: 'POST', body: '{}' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    await post.arrayBuffer();
  });

  test('a path that tries to leave the ui folder is a 404 and never the file it names', async () => {
    const { server } = await serve();
    const secret = join(UI_DIR, '..', 'package.json');
    assert.ok(existsSync(secret), 'the file the attacks aim at exists');
    const attempts = [
      '/../package.json',
      '/%2e%2e/package.json',
      '/%2E%2E/%2E%2E/package.json',
      '/css/../../package.json',
      '/css/..%2f..%2fpackage.json',
      '/..%5cpackage.json',
      '/css/..%5c..%5cpackage.json',
      '/js/%00.js',
      '/%2e%2e%2fpackage.json',
      '/.env',
      '/css/.hidden',
      '/src/main.ts',
      '/etc/passwd',
      '//etc/passwd',
      '/css//..//..//package.json',
    ];
    for (const target of attempts) {
      const response = await rawGet(server.port, target);
      assert.ok([400, 404].includes(response.status), `${target} gave ${response.status}`);
      assert.ok(!response.body.includes('"mid-call-messaging"'), `${target} leaked the file`);
    }
  });

  test('a directory, an unknown extension and a missing file are 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcm-ui-'));
    scratch.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>x</title>');
    writeFileSync(join(dir, 'binary.exe'), 'nope');
    const { url } = await serve({}, { uiDir: dir });
    assert.equal((await fetch(`${url}/`)).status, 200);
    for (const path of ['/binary.exe', '/css', '/nothing.js']) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.status, 404, path);
      await response.arrayBuffer();
    }
  });

  test('resolveStatic maps the pages and refuses the rest before the disk is touched', () => {
    const root = join(tmpdir(), 'ui-root');
    assert.equal(resolveStatic(root, '/'), join(root, 'index.html'));
    assert.equal(resolveStatic(root, '/login/'), join(root, 'login.html'));
    assert.equal(resolveStatic(root, '/js/app.js'), join(root, 'js', 'app.js'));
    assert.equal(resolveStatic(root, '/sw.js'), join(root, 'vendor', 'sent-voice-client', 'sw.js'));
    for (const bad of ['/../x', '/a/../../x', '/%2e%2e/x', '/a\\b', '/a%5cb', '/a%00', '/%zz', '/.git/config', '/a/.b']) assert.equal(resolveStatic(root, bad), null, bad);
  });
});

describe('the pages behind the links in the texts', () => {
  const EXPIRED = /This link has expired or is not valid\. Call the help desk again and ask for a new one\./;
  const billUrl = (url: string, token: string, path = '/help/billing') => `${url}${path}?t=${encodeURIComponent(token)}`;

  test('the outage page is public and needs no token, even when the dashboard has a password', async () => {
    const { url } = await serve();
    const outage = await fetch(`${url}/help/outage`);
    assert.equal(outage.status, 200);
    assert.match(outage.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
    const text = await outage.text();
    assert.match(text, /No known outage/);
    assert.match(text, /Sample page from the mid-call-messaging repo\. Replace LINK_BASE_URL with your own site\./);
    assert.equal(`/help${LINK_KINDS.outage_status.path}`, '/help/outage', 'the outage link of src/links.ts opens this page');
  });

  test('the outage page ignores the query string and never echoes it', async () => {
    const { url, h } = await serve();
    const acct = '0123456789abcdef0123';
    const plain = await (await fetch(`${url}/help/outage`)).text();
    const withQuery = await (await fetch(`${url}/help/outage?acct=${acct}&name=%3Cscript%3Ealert(1)%3C/script%3E&next=https://evil.example`)).text();
    assert.equal(withQuery, plain);
    assert.ok(!withQuery.includes(acct) && !withQuery.includes('evil.example') && !/<script/i.test(withQuery));
    assert.ok(h.logs.every((line) => !line.includes(acct)));
  });

  test('the bill link of a text opens the bill, at the address of src/links.ts and at the short alias, with no form of any kind', async () => {
    const { url, h } = await serve();
    const token = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000);
    assert.equal(`/help${LINK_KINDS.bill.path}`, '/help/billing');
    for (const path of ['/help/billing', '/help/bill', '/help/billing/']) {
      const response = await fetch(billUrl(url, token, path));
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
      const html = await response.text();
      assert.match(html, /Sample bill from the mid-call-messaging repo\. Replace LINK_BASE_URL with your own site\./);
      assert.match(html, /Elena B\./);
      assert.match(html, /Account ending in \d{4}/);
      assert.match(html, /disabled>Pay now \(sample, does nothing\)/);
      assert.doesNotMatch(html, /<form|<input|<script|type="password"|Sign in/i, 'the page has no sign in and no script');
    }
  });

  test('the bill page is never cached, never sends its address on, is kept out of search results, and has the strict headers', async () => {
    const { url, h } = await serve();
    const token = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000);
    for (const target of [billUrl(url, token), `${url}/help/billing`]) {
      const response = await fetch(target);
      assert.equal(response.headers.get('cache-control'), 'no-store', target);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer', target);
      assert.equal(response.headers.get('x-robots-tag'), 'noindex', target);
      assert.equal(response.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY, target);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', target);
      assert.equal(response.headers.get('x-frame-options'), 'DENY', target);
      assert.equal(response.headers.get('set-cookie'), null);
      await response.arrayBuffer();
    }
  });

  test('a link that is missing, altered, expired or for nobody gets the same plain 410, so it says nothing about why', async () => {
    const { url, h } = await serve();
    const good = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000);
    const [version = '', id = '', expires = '', signature = ''] = good.split('.');
    const tomId = Buffer.from(TOM.id, 'utf8').toString('base64url');
    const expired = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now() - 2 * 3_600_000, 30 * 60_000);
    const stranger = createBillToken('cus_does_not_exist', h.config.linkSecret, h.clock.now(), 30 * 60_000);
    const wrongKey = createBillToken(ELENA.id, 'another-link-secret-0123456789', h.clock.now(), 30 * 60_000);
    const attempts = [
      '',
      'garbage',
      `${version}.${id}.${expires}.${signature.slice(0, -2)}AA`,
      `${version}.${id}.${Number(expires) + 86_400}.${signature}`,
      `${version}.${tomId}.${expires}.${signature}`,
      expired,
      stranger,
      wrongKey,
      'x'.repeat(5000),
    ];
    const bodies = new Set<string>();
    for (const token of attempts) {
      const response = await fetch(`${url}/help/billing${token === '' ? '' : `?t=${encodeURIComponent(token)}`}`);
      assert.equal(response.status, 410, token.slice(0, 20));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-robots-tag'), 'noindex');
      const html = await response.text();
      assert.match(html, EXPIRED);
      assert.ok(!token || !html.includes(token), 'the token is never echoed');
      bodies.add(html);
    }
    assert.equal(bodies.size, 1, 'every reason gives the same page');
    h.clock.advance(31 * 60_000);
    assert.equal((await fetch(billUrl(url, good))).status, 410, 'a link that was good stops working when the time is up');
  });

  test('the token is the only input: other query parameters are ignored and never echoed', async () => {
    const { url, h } = await serve();
    const token = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000);
    const plain = await (await fetch(billUrl(url, token))).text();
    const noisy = await (await fetch(`${billUrl(url, token)}&acct=${TOM.accountNumber}&name=%3Cscript%3Ealert(1)%3C/script%3E&customer=${TOM.id}&t=other`)).text();
    assert.equal(noisy, plain);
    assert.ok(!noisy.includes(token) && !noisy.includes(TOM.accountNumber) && !noisy.includes('script'));
    assert.ok(h.logs.every((line) => !line.includes(token)));
  });

  test('a token for one customer never shows another', async () => {
    const { url, h } = await serve();
    const elena = await (await fetch(billUrl(url, createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000)))).text();
    const tom = await (await fetch(billUrl(url, createBillToken(TOM.id, h.config.linkSecret, h.clock.now(), 30 * 60_000)))).text();
    assert.match(elena, /Elena B\./);
    assert.doesNotMatch(elena, /Tom N\./);
    assert.match(tom, /Tom N\./);
    assert.doesNotMatch(tom, /Elena/);
  });

  test('the bill page takes GET only', async () => {
    const { url, h } = await serve();
    const token = createBillToken(ELENA.id, h.config.linkSecret, h.clock.now(), 30 * 60_000);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = await fetch(billUrl(url, token), { method, ...(method !== 'DELETE' && { body: '{}' }) });
      assert.equal(response.status, 405, method);
      await response.arrayBuffer();
    }
  });
});

describe('the API through a real socket', () => {
  test('sign in, then read the summary with the cookie, and the cookie carries the safe flags', async () => {
    const { url, h } = await serve();
    await recordCall(h);
    assert.equal((await fetch(`${url}/api/admin/summary`)).status, 401);
    const login = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const summary = await fetch(`${url}/api/admin/summary`, { headers: { cookie: setCookie.split(';')[0] as string } });
    assert.equal(summary.status, 200);
    assert.equal(((await summary.json()) as { calls: number }).calls, 1);
  });

  test('the lockout follows the socket address, so a spoofed forwarding header does not help without a trusted proxy', async () => {
    const { url } = await serve();
    const attempt = (password: string, forwarded: string) =>
      fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url, 'x-forwarded-for': forwarded }, body: JSON.stringify({ password }) });
    for (let n = 0; n < 5; n++) assert.equal((await attempt('wrong', `198.51.100.${n}`)).status, 401);
    assert.equal((await attempt(ADMIN_PASSWORD, '198.51.100.250')).status, 429);
  });

  test('a page on another site cannot post with the cookie of the admin', async () => {
    const { url } = await serve();
    const response = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    assert.equal(response.status, 403);
  });

  test('a body over the limit is 413 and the connection is closed', async () => {
    const { url } = await serve();
    const response = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ password: 'x'.repeat(MAX_BODY_BYTES + 100) }) });
    assert.equal(response.status, 413);
    assert.equal(((await response.json()) as { code: string }).code, 'too_large');
  });

  test('a signed webhook over the socket updates the text', async () => {
    const { url, h } = await serve();
    const { textIds, messageIds } = await recordCall(h);
    const raw = JSON.stringify(messageEvent(messageIds[1], 'delivered'));
    const response = await fetch(`${url}/webhooks/sent`, { method: 'POST', headers: signedHeaders(WEBHOOK_SECRET, raw, Math.floor(h.clock.time / 1000)), body: raw });
    assert.equal(response.status, 200);
    assert.equal((await h.store.getText(textIds[1]))?.status, 'delivered');
  });

  test('a request with a broken host header is a 400', async () => {
    const { server } = await serve();
    const socket = connect(server.port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('GET /healthz HTTP/1.1\r\nHost: bad host/with spaces\r\nConnection: close\r\n\r\n');
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk as Buffer);
    assert.match(Buffer.concat(chunks).toString('utf8'), /^HTTP\/1\.1 400/);
  });
});

describe('closing', () => {
  test('close stops new connections and finishes even when a client keeps its connection open', async () => {
    const { server, url } = await serve();
    const idle = connect(server.port, '127.0.0.1');
    await once(idle, 'connect');
    idle.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n');
    await once(idle, 'data');
    const started = Date.now();
    await server.close();
    assert.ok(Date.now() - started < 2000, 'close does not wait for an idle keep-alive connection');
    await assert.rejects(fetch(`${url}/healthz`));
    idle.destroy();
  });

  test('the port is taken: starting a second server there fails with an error and does not hang', async () => {
    const { server, h } = await serve();
    await assert.rejects(startServer({ api: h.api, host: '127.0.0.1', port: server.port, trustProxy: false }), /EADDRINUSE/);
  });
});

describe('process level handlers', () => {
  const setup = () => {
    const target = new EventEmitter();
    const lines: string[] = [];
    const exits: number[] = [];
    installProcessHandlers({ info: (line) => lines.push(line), warn: (line) => lines.push(line) }, target, (code) => exits.push(code));
    return { target, lines, exits };
  };

  test('an unhandled rejection is logged with a redacted message and the process keeps running', () => {
    const { target, lines, exits } = setup();
    target.emit('unhandledRejection', new Error('database is locked for call 482915 at /srv/app/src/store.ts:12'));
    target.emit('unhandledRejection', 'a plain string reason');
    target.emit('unhandledRejection', { not: 'an error' });
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? '', /unhandled promise rejection/);
    assert.match(lines[0] ?? '', /Live calls continue/);
    assert.ok(lines.every((line) => !line.includes('482915')), 'long digit runs are redacted');
    assert.deepEqual(exits, []);
  });

  test('an uncaught exception is logged and the process exits with a non zero code, once per event', () => {
    const { target, lines, exits } = setup();
    target.emit('uncaughtException', new TypeError('cannot read properties of undefined'));
    assert.deepEqual(exits, [1]);
    assert.match(lines[0] ?? '', /uncaught exception/);
    assert.match(lines[0] ?? '', /TypeError: cannot read properties/);
    assert.ok(!/\bat\b.*:\d+:\d+/.test(lines[0] ?? ''), 'no stack trace');
  });

  test('a very long message is cut', () => {
    const { target, lines } = setup();
    target.emit('unhandledRejection', new Error('x'.repeat(5000)));
    assert.ok((lines[0]?.length ?? 0) < 400);
  });
});
