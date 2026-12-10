import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { AdminAuth, clientAddress, hostName, isLoopbackRequest, isSecure, MAX_CONCURRENT_CHECKS, MAX_LOGIN_FAILURES, proxyHops, SESSION_COOKIE, SESSION_SECONDS, safeEqualBytes, sameOrigin, WindowCounter } from '../src/auth';
import { TestClock } from './helpers';

const PASSWORD = 'correct-horse-battery';
const SECRET = 'unit-test-session-secret-0123456789';

function setup(options: { password?: string; secret?: string; trust?: boolean | number | string } = {}) {
  const clock = new TestClock();
  const auth = new AdminAuth({ password: options.password ?? PASSWORD, sessionSecret: options.secret ?? SECRET, trustProxy: options.trust ?? false, clock: clock.now });
  return { clock, auth };
}

const request = (headers: Record<string, string> = {}, url = 'http://localhost:8080/api/login') => new Request(url, { method: 'POST', headers: { host: new URL(url).host, ...headers } });
const cookieOf = (setCookie: string | null) => (setCookie ?? '').split(';')[0] as string;

describe('the session cookie', () => {
  test('a right password gives a cookie that works, and the cookie has the safe flags', async () => {
    const { auth } = setup();
    const result = await auth.login(request(), '203.0.113.5', PASSWORD);
    assert.ok(result.ok && result.cookie);
    const cookie = result.cookie;
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=\\d+\\.[0-9a-f]{24}\\.[A-Za-z0-9_-]+;`));
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Strict/);
    assert.match(cookie, /; Path=\//);
    assert.match(cookie, new RegExp(`; Max-Age=${SESSION_SECONDS}`));
    assert.doesNotMatch(cookie, /Secure/, 'plain http on loopback has no Secure flag');
    assert.equal(auth.isSignedIn(cookieOf(cookie)), true);
  });

  test('the cookie is Secure over https, behind a trusted proxy that says https, and on a host that is not loopback', async () => {
    const direct = await setup().auth.login(request({}, 'https://help.example.com/api/login'), 'a', PASSWORD);
    assert.ok(direct.ok && direct.cookie?.includes('; Secure'));
    const proxied = await setup({ trust: 1 }).auth.login(request({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'help.example.com' }), 'a', PASSWORD);
    assert.ok(proxied.ok && proxied.cookie?.includes('; Secure'));
    const lan = await setup().auth.login(request({}, 'http://192.0.2.10:8080/api/login'), 'a', PASSWORD);
    assert.ok(lan.ok && lan.cookie?.includes('; Secure'));
  });

  test('a proxy header is ignored when no proxy is trusted', async () => {
    const result = await setup({ trust: false }).auth.login(request({ 'x-forwarded-proto': 'https' }), 'a', PASSWORD);
    assert.ok(result.ok && !result.cookie?.includes('Secure'));
  });

  test('the session ends after twelve hours', async () => {
    const { auth, clock } = setup();
    const result = await auth.login(request(), 'a', PASSWORD);
    assert.ok(result.ok && result.cookie);
    const cookie = cookieOf(result.cookie);
    clock.advance((SESSION_SECONDS - 1) * 1000);
    assert.equal(auth.isSignedIn(cookie), true);
    clock.advance(2000);
    assert.equal(auth.isSignedIn(cookie), false);
  });

  test('a changed expiry, a changed signature and a cookie made with another secret are all refused', async () => {
    const { auth, clock } = setup();
    const result = await auth.login(request(), 'a', PASSWORD);
    assert.ok(result.ok && result.cookie);
    const value = cookieOf(result.cookie).slice(SESSION_COOKIE.length + 1);
    const [expires = '', id = '', signature = ''] = value.split('.');
    const later = String(Number(expires) + 86_400);
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${later}.${id}.${signature}`), false, 'a later expiry');
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${expires}.${'0'.repeat(24)}.${signature}`), false, 'another session id');
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${expires}.${id}.${signature.slice(0, -2)}AA`), false, 'a changed signature');
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${expires}.${id}.`), false);
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${expires}.${id}.${signature}.extra`), false);
    assert.equal(auth.isSignedIn(`${SESSION_COOKIE}=${'9'.repeat(40)}.${id}.${signature}`), false);
    const other = setup({ secret: 'another-session-secret-9876543210' });
    other.clock.time = clock.time;
    assert.equal(other.auth.isSignedIn(cookieOf(result.cookie)), false);
  });

  test('a new password ends every session made with the old one', async () => {
    const { auth } = setup();
    const result = await auth.login(request(), 'a', PASSWORD);
    assert.ok(result.ok && result.cookie);
    assert.equal(setup({ password: 'a-different-password' }).auth.isSignedIn(cookieOf(result.cookie)), false);
  });

  test('finds the cookie among others and ignores one with a similar name', async () => {
    const { auth } = setup();
    const result = await auth.login(request(), 'a', PASSWORD);
    assert.ok(result.ok && result.cookie);
    const mine = cookieOf(result.cookie);
    assert.equal(auth.isSignedIn(`theme=dark; ${mine}; other=1`), true);
    assert.equal(auth.isSignedIn(`x${mine}`), false);
    assert.equal(auth.isSignedIn(null), false);
  });

  test('logout gives a cookie that expires at once', async () => {
    const { auth } = setup();
    assert.match(auth.logoutCookie(request()), /^mcm_admin_session=; .*Max-Age=0/);
  });

  test('with no password set, everyone counts as signed in and a login sets no cookie', async () => {
    const { auth } = setup({ password: '' });
    assert.equal(auth.required, false);
    assert.equal(auth.isSignedIn(null), true);
    const result = await auth.login(request(), 'a', '');
    assert.deepEqual(result, { ok: true, cookie: null });
  });
});

describe('the login lockout', () => {
  test('locks an address after five wrong passwords, and a right one is refused while it is locked', async () => {
    const { auth } = setup();
    for (let n = 0; n < MAX_LOGIN_FAILURES; n++) {
      const result = await auth.login(request(), '203.0.113.5', `guess ${n}`);
      assert.ok(!result.ok && result.status === 401);
    }
    const locked = await auth.login(request(), '203.0.113.5', PASSWORD);
    assert.ok(!locked.ok && locked.status === 429 && locked.code === 'rate_limited');
    assert.ok(!locked.ok && (locked.retryAfter ?? 0) > 0 && (locked.retryAfter ?? 0) <= 300);
  });

  test('another address is not affected, and the lock ends after five minutes', async () => {
    const { auth, clock } = setup();
    for (let n = 0; n < MAX_LOGIN_FAILURES; n++) await auth.login(request(), '203.0.113.5', 'nope');
    assert.ok((await auth.login(request(), '203.0.113.6', PASSWORD)).ok);
    clock.advance(5 * 60_000 + 1000);
    assert.ok((await auth.login(request(), '203.0.113.5', PASSWORD)).ok);
  });

  test('a right password clears the failures of that address', async () => {
    const { auth } = setup();
    for (let n = 0; n < MAX_LOGIN_FAILURES - 1; n++) await auth.login(request(), '203.0.113.5', 'nope');
    assert.ok((await auth.login(request(), '203.0.113.5', PASSWORD)).ok);
    for (let n = 0; n < MAX_LOGIN_FAILURES - 1; n++) assert.equal((await auth.login(request(), '203.0.113.5', 'nope')).ok, false);
    assert.ok((await auth.login(request(), '203.0.113.5', PASSWORD)).ok, 'four more failures are still below the limit');
  });

  test('behind a proxy, the address comes from the nearest trusted hop, so a client cannot choose its own', async () => {
    const { auth } = setup({ trust: 1 });
    for (let n = 0; n < MAX_LOGIN_FAILURES; n++) {
      await auth.login(request({ 'x-forwarded-for': `198.51.100.${n}, 203.0.113.5` }), '10.0.0.2', 'nope');
    }
    const locked = await auth.login(request({ 'x-forwarded-for': '198.51.100.99, 203.0.113.5' }), '10.0.0.2', PASSWORD);
    assert.ok(!locked.ok && locked.status === 429);
  });
});

describe('client addresses', () => {
  test('without a trusted proxy the header is ignored', async () => {
    assert.equal(clientAddress(new Headers({ 'x-forwarded-for': '198.51.100.1' }), '203.0.113.5', false), '203.0.113.5');
    assert.equal(clientAddress(new Headers(), undefined, false), 'unknown');
  });

  test('counts hops from the right', async () => {
    const headers = new Headers({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' });
    assert.equal(clientAddress(headers, 'x', 1), '3.3.3.3');
    assert.equal(clientAddress(headers, 'x', 2), '2.2.2.2');
    assert.equal(clientAddress(headers, 'x', 9), '1.1.1.1');
    assert.equal(clientAddress(headers, 'x', true), '3.3.3.3');
  });

  test('proxyHops reads a number as that many hops and true as one', async () => {
    assert.deepEqual([false, true, 0, 1, 2].map((value) => proxyHops(value)), [0, 1, 0, 1, 2]);
  });

  test('any other TRUST_PROXY value is an error at startup, and not a guess', async () => {
    for (const bad of ['loopback', '', '10.0.0.0/8', -1, 1.5, Number.NaN]) assert.throws(() => proxyHops(bad), /TRUST_PROXY must be true, false or a whole number/, String(bad));
    assert.throws(() => setup({ trust: 'loopback' }), /TRUST_PROXY/);
  });
});

describe('same origin', () => {
  const post = (headers: Record<string, string>, url = 'http://localhost:8080/api/login') => new Request(url, { method: 'POST', headers: { host: new URL(url).host, ...headers } });

  test('accepts the origin of the page and a request without Origin from a tool', async () => {
    assert.equal(sameOrigin(post({ origin: 'http://localhost:8080' }), false), true);
    assert.equal(sameOrigin(post({}), false), true);
    assert.equal(sameOrigin(post({ 'sec-fetch-site': 'same-origin' }), false), true);
  });

  test('refuses another site, another port, an unparsable origin and a browser that says cross-site', async () => {
    assert.equal(sameOrigin(post({ origin: 'https://evil.example' }), false), false);
    assert.equal(sameOrigin(post({ origin: 'http://localhost:9999' }), false), false);
    assert.equal(sameOrigin(post({ origin: 'null' }), false), false);
    assert.equal(sameOrigin(post({ origin: 'file:///etc/passwd' }), false), false);
    assert.equal(sameOrigin(post({ 'sec-fetch-site': 'cross-site' }), false), false);
    assert.equal(sameOrigin(post({ 'sec-fetch-site': 'same-site' }), false), false);
  });

  test('behind a trusted proxy the public host is the one that counts', async () => {
    const behind = (origin: string, trust: boolean) => sameOrigin(post({ origin, 'x-forwarded-host': 'help.example.com', 'x-forwarded-proto': 'https' }), trust);
    assert.equal(behind('https://help.example.com', true), true);
    assert.equal(behind('http://localhost:8080', true), false);
    assert.equal(behind('https://help.example.com', false), false, 'the forwarded host is ignored without a trusted proxy');
  });
});

describe('isSecure', () => {
  test('is false only for plain http to a loopback name', async () => {
    assert.equal(isSecure(request({}, 'http://127.0.0.1:8080/'), false), false);
    assert.equal(isSecure(request({}, 'http://localhost:8080/'), false), false);
    assert.equal(isSecure(request({ host: '[::1]:8080' }, 'http://[::1]:8080/'), false), false);
    assert.equal(isSecure(request({}, 'http://help.example.com/'), false), true);
    assert.equal(isSecure(request({}, 'https://localhost/'), false), true);
  });
});

describe('WindowCounter and safeEqualBytes', () => {
  test('forgets events that leave the window', async () => {
    const clock = new TestClock();
    const counter = new WindowCounter(2, 1000, clock.now);
    counter.record('a');
    counter.record('a');
    assert.equal(counter.blocked('a'), true);
    assert.equal(counter.blocked('b'), false);
    clock.advance(1001);
    assert.equal(counter.blocked('a'), false);
  });

  test('keeps a bounded number of keys', async () => {
    const clock = new TestClock();
    const counter = new WindowCounter(1, 60_000, clock.now);
    for (let n = 0; n < 12_000; n++) counter.record(`10.0.${Math.floor(n / 250)}.${n % 250}`);
    // A flood of addresses does not make the process grow without end. The latest key is still counted.
    assert.equal(counter.blocked('10.0.47.249'), true);
  });

  test('safeEqualBytes compares whole strings of any length', () => {
    assert.equal(safeEqualBytes('abc', 'abc'), true);
    assert.equal(safeEqualBytes('abc', 'abd'), false);
    assert.equal(safeEqualBytes('abc', 'abcd'), false);
    assert.equal(safeEqualBytes('', ''), true);
  });
});

describe('logging out', () => {
  const signIn = async (auth: AdminAuth) => {
    const result = await auth.login(request(), 'a', PASSWORD);
    assert.ok(result.ok && result.cookie);
    return cookieOf(result.cookie);
  };

  test('ends the session, so a copy of the cookie stops working, and leaves other sessions alone', async () => {
    const { auth } = setup();
    const mine = await signIn(auth);
    const other = await signIn(auth);
    const stolen = mine;
    assert.notEqual(mine, other, 'each sign in has its own session id');
    auth.revoke(mine);
    assert.equal(auth.isSignedIn(stolen), false);
    assert.equal(auth.isSignedIn(other), true);
  });

  test('a cookie that is not valid revokes nothing and cannot fill the list', async () => {
    const { auth } = setup();
    const mine = await signIn(auth);
    auth.revoke(`${SESSION_COOKIE}=1.${'a'.repeat(24)}.forged`);
    auth.revoke(null);
    assert.equal(auth.revokedCount, 0);
    assert.equal(auth.isSignedIn(mine), true);
  });

  test('forgets a revoked session when its cookie would have expired anyway', async () => {
    const { auth, clock } = setup();
    const mine = await signIn(auth);
    auth.revoke(mine);
    assert.equal(auth.revokedCount, 1);
    clock.advance((SESSION_SECONDS + 1) * 1000);
    assert.equal(auth.revokedCount, 0);
    assert.equal(auth.isSignedIn(mine), false, 'it is expired');
  });

  test('revoking twice is harmless', async () => {
    const { auth } = setup();
    const mine = await signIn(auth);
    auth.revoke(mine);
    auth.revoke(mine);
    assert.equal(auth.revokedCount, 1);
  });
});

describe('the lockout counter at its key limit', () => {
  test('drops the key that was updated longest ago, and keeps the counts of the others', async () => {
    const clock = new TestClock();
    const counter = new WindowCounter(2, 60_000, clock.now, 3);
    counter.record('victim');
    counter.record('victim');
    assert.equal(counter.blocked('victim'), true);
    counter.record('a');
    counter.record('b');
    // 'victim' is the oldest key. Updating it again makes it the newest, so the next new key pushes out 'a'.
    counter.record('victim');
    counter.record('c');
    assert.equal(counter.blocked('victim'), true, 'the count of a key in use survives a flood of new keys');
    assert.equal(counter.blocked('a'), false);
    for (let n = 0; n < 50; n++) counter.record(`flood-${n}`);
    assert.equal(counter.blocked('flood-49'), false, 'one failure is below the limit');
    assert.equal(counter.blocked('victim'), false, 'a key that nobody has touched since is the one that goes');
  });

  test('a key that is still locked stays locked while other addresses fail once each', async () => {
    const clock = new TestClock();
    const counter = new WindowCounter(2, 60_000, clock.now, 100);
    for (let n = 0; n < 2; n++) counter.record('attacker');
    for (let n = 0; n < 99; n++) counter.record(`other-${n}`);
    assert.equal(counter.blocked('attacker'), true);
  });
});

describe('the host of a request', () => {
  test('names loopback hosts with and without a port, and not a rebound name', async () => {
    const at = (host: string, headers: Record<string, string> = {}, trust: boolean | number | string = false) => isLoopbackRequest(request({ host, ...headers }, `http://${host}/`), trust);
    for (const host of ['localhost:8080', '127.0.0.1:8080', '127.0.0.1', '[::1]:8080', 'localhost']) assert.equal(at(host), true, host);
    for (const host of ['evil.example', 'evil.example:8080', '127.0.0.1.evil.example', 'localhost.evil.example:8080', '192.0.2.5:8080']) assert.equal(at(host), false, host);
    assert.equal(at('localhost:8080', { 'x-forwarded-host': 'evil.example' }, false), true, 'a forwarded host is ignored without a trusted proxy');
    assert.equal(at('localhost:8080', { 'x-forwarded-host': 'evil.example' }, 1), false, 'and counts behind one');
    assert.deepEqual(['a.b:80', '[::1]:9', 'plain'].map(hostName), ['a.b', '[::1]', 'plain']);
  });
});

describe('the password check', () => {
  test('accepts the right password and refuses near misses, a prefix, an extension and an empty password', async () => {
    const { auth } = setup();
    assert.equal((await auth.login(request(), '203.0.113.1', PASSWORD)).ok, true);
    for (const wrong of ['', PASSWORD.slice(0, -1), `${PASSWORD}x`, PASSWORD.toUpperCase(), ` ${PASSWORD}`, PASSWORD.replace('h', 'H')]) {
      const result = await auth.login(request(), `203.0.113.${wrong.length + 10}`, wrong);
      assert.ok(!result.ok && result.status === 401, JSON.stringify(wrong));
    }
  });

  test('a password of any length is handled, and one longer than the limit is refused without being hashed', async () => {
    const { auth } = setup();
    const long = 'x'.repeat(100_000);
    const started = Date.now();
    const result = await auth.login(request(), '203.0.113.1', long);
    assert.ok(!result.ok && result.status === 401);
    assert.ok(Date.now() - started < 500, 'refused without the cost of a hash');
    const unicode = setup({ password: 'pässwörd-日本語-🔐-long-enough' });
    assert.equal((await unicode.auth.login(request(), 'a', 'pässwörd-日本語-🔐-long-enough')).ok, true);
    assert.equal((await unicode.auth.login(request(), 'b', 'passwörd-日本語-🔐-long-enough')).ok, false);
  });

  test('keeps the event loop free while it hashes: a timer fires during a batch of checks', async () => {
    const { auth } = setup();
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      await Promise.all(Array.from({ length: MAX_CONCURRENT_CHECKS }, (_, n) => auth.login(request(), `198.51.100.${n}`, `wrong ${n}`)));
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 2, `the timer ran ${ticks} times while ${MAX_CONCURRENT_CHECKS} checks were hashing`);
  });

  test('turns away an attempt beyond the number of checks that may run at once, with Retry-After, and counts nothing against its address', async () => {
    const { auth } = setup();
    const attempts = Array.from({ length: MAX_CONCURRENT_CHECKS + 3 }, (_, n) => auth.login(request(), `198.51.100.${n}`, 'wrong'));
    const results = await Promise.all(attempts);
    assert.equal(results.filter((result) => !result.ok && result.status === 401).length, MAX_CONCURRENT_CHECKS);
    const busy = results.filter((result) => !result.ok && result.status === 429);
    assert.equal(busy.length, 3);
    assert.ok(busy.every((result) => !result.ok && result.code === 'busy' && result.retryAfter === 1));
    // The turned away addresses used no attempt, and the gate is free again once the checks finish.
    const again = await auth.login(request(), `198.51.100.${MAX_CONCURRENT_CHECKS + 2}`, PASSWORD);
    assert.equal(again.ok, true);
  });

  test('attempts started together from one address are counted before any is compared, so a burst cannot guess more than the limit', async () => {
    const clock = new TestClock();
    const auth = new AdminAuth({ password: PASSWORD, sessionSecret: SECRET, trustProxy: false, clock: clock.now, maxConcurrentChecks: 20 });
    const burst = await Promise.all(Array.from({ length: 12 }, (_, n) => auth.login(request(), '203.0.113.50', `guess ${n}`)));
    assert.equal(burst.filter((result) => !result.ok && result.status === 401).length, MAX_LOGIN_FAILURES);
    assert.equal(burst.filter((result) => !result.ok && result.code === 'rate_limited').length, 12 - MAX_LOGIN_FAILURES);
    const right = await auth.login(request(), '203.0.113.50', PASSWORD);
    assert.ok(!right.ok && right.status === 429, 'the address is locked, even for the right password');
  });

  test('a right password inside a burst still signs in, and clears the count', async () => {
    const { auth } = setup();
    const results = await Promise.all([auth.login(request(), '203.0.113.60', 'wrong'), auth.login(request(), '203.0.113.60', PASSWORD)]);
    assert.ok(results[1].ok);
    for (let n = 0; n < MAX_LOGIN_FAILURES - 1; n++) assert.equal((await auth.login(request(), '203.0.113.60', 'nope')).ok, false);
    assert.equal((await auth.login(request(), '203.0.113.60', PASSWORD)).ok, true, 'the count started again after the right password');
  });

  test('the module has no synchronous scrypt, and the password is never compared as text', () => {
    const source = readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /scryptSync|pbkdf2Sync|createHash/);
    assert.match(source, /scrypt\(password, salt/);
  });
});
