import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadConfig } from '../src/config';
import { buildLink, createBillToken, isLinkKind, LINK_KIND_NAMES, LINK_KINDS, linkBaseKind, sampleBill, verifyBillToken } from '../src/links';
import type { CustomerRecord } from '../src/store';
import { ELENA, testEnv, TOM } from './helpers';

const SECRET = 'link-secret-for-tests-0123456789';
const config = { linkBaseUrl: 'https://help.brightline-fiber.example', linkSecret: SECRET, linkTtlMs: 30 * 60_000 };
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

describe('link kinds', () => {
  test('the allowlist has the outage page for an identified account and the bill for a verified caller', () => {
    assert.deepEqual([...LINK_KIND_NAMES].sort(), ['bill', 'outage_status']);
    assert.equal(LINK_KINDS.outage_status.needs, 'account');
    assert.equal(LINK_KINDS.bill.needs, 'verified');
  });

  test('anything outside the allowlist is rejected, including inherited object keys', () => {
    for (const value of ['payment', 'https://evil.example', '__proto__', 'constructor', 'toString', '', 7, null, undefined]) {
      assert.equal(isLinkKind(value), false, String(value));
    }
    assert.equal(isLinkKind('bill'), true);
  });
});

describe('buildLink', () => {
  test('the bill link is the base URL, the path of the kind and one token that opens that customer\'s bill', () => {
    const url = new URL(buildLink('bill', ELENA, config, NOW));
    assert.equal(url.origin, config.linkBaseUrl);
    assert.equal(url.pathname, '/billing');
    assert.deepEqual([...url.searchParams.keys()], ['t']);
    assert.deepEqual(verifyBillToken(url.searchParams.get('t') ?? '', SECRET, NOW), { customerId: ELENA.id });
  });

  test('the outage link is a public page: no token, no account reference, no query at all', () => {
    const url = new URL(buildLink('outage_status', ELENA, config, NOW));
    assert.equal(url.pathname, '/outage');
    assert.equal(url.search, '');
    assert.equal(buildLink('outage_status', ELENA, config, NOW), buildLink('outage_status', TOM, config, NOW), 'the same for every caller');
  });

  test('the token expires after the time to live and not before', () => {
    const token = new URL(buildLink('bill', ELENA, { ...config, linkTtlMs: 10 * 60_000 }, NOW)).searchParams.get('t') ?? '';
    assert.ok(verifyBillToken(token, SECRET, NOW + 10 * 60_000 - 1));
    assert.equal(verifyBillToken(token, SECRET, NOW + 10 * 60_000), null);
  });

  test('holds no readable personal data: no name, number, account number, area or internal id', () => {
    const link = buildLink('bill', ELENA, config, NOW).toLowerCase();
    for (const secret of [ELENA.name.split(' ')[0] ?? '', ELENA.name.split(' ')[1] ?? '', ELENA.phone.slice(-7), ELENA.accountNumber, ELENA.id, ELENA.outageArea]) {
      assert.ok(!link.includes(secret.toLowerCase()), `${secret} is in the link`);
    }
  });

  test('a base URL with a path keeps it', () => {
    const url = new URL(buildLink('bill', ELENA, { ...config, linkBaseUrl: 'https://example.test/help' }, NOW));
    assert.equal(url.pathname, '/help/billing');
  });
});

describe('bill tokens', () => {
  const token = createBillToken(ELENA.id, SECRET, NOW, 60_000);
  const parts = token.split('.');
  const rebuild = (changes: Partial<Record<0 | 1 | 2 | 3, string>>) => parts.map((part, index) => changes[index as 0 | 1 | 2 | 3] ?? part).join('.');
  const flip = (value: string, at: number) => `${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}`;

  test('is v1, url safe, unpadded, with the customer, the expiry in seconds and a 256 bit signature', () => {
    assert.match(token, /^v1\.[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]{43}$/);
    assert.equal(token.includes('='), false);
    assert.equal(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'), ELENA.id);
    assert.equal(parts[2], String(NOW / 1000 + 60));
  });

  test('round trips to the customer id, for ids with any characters', () => {
    for (const id of [ELENA.id, TOM.id, 'cus_x', 'a.b', 'ünï cödé ✓', 'x'.repeat(100)]) {
      assert.deepEqual(verifyBillToken(createBillToken(id, SECRET, NOW, 60_000), SECRET, NOW), { customerId: id }, id);
    }
  });

  test('a token that was altered in any part is refused', () => {
    assert.equal(verifyBillToken(rebuild({ 0: 'v2' }), SECRET, NOW), null, 'version');
    assert.equal(verifyBillToken(rebuild({ 1: Buffer.from(TOM.id).toString('base64url') }), SECRET, NOW), null, 'customer');
    assert.equal(verifyBillToken(rebuild({ 2: String(Number(parts[2]) + 3600) }), SECRET, NOW), null, 'expiry');
    assert.equal(verifyBillToken(rebuild({ 3: flip(parts[3] ?? '', 0) }), SECRET, NOW), null, 'first character of the signature');
    assert.equal(verifyBillToken(rebuild({ 3: flip(parts[3] ?? '', 42) }), SECRET, NOW), null, 'last character of the signature');
    assert.equal(verifyBillToken(rebuild({ 3: (parts[3] ?? '').slice(1) }), SECRET, NOW), null, 'a shorter signature');
    assert.equal(verifyBillToken(`${token}A`, SECRET, NOW), null, 'a longer signature');
    assert.equal(verifyBillToken(`${token}.extra`, SECRET, NOW), null, 'an extra part');
    assert.equal(verifyBillToken(parts.slice(0, 3).join('.'), SECRET, NOW), null, 'no signature');
  });

  test('is valid until the second it names and not from it, and a fraction of a second rounds the expiry up', () => {
    const expires = NOW + 60_000;
    assert.ok(verifyBillToken(token, SECRET, expires - 1));
    assert.equal(verifyBillToken(token, SECRET, expires), null);
    assert.equal(verifyBillToken(token, SECRET, expires + 1), null);
    const rounded = createBillToken(ELENA.id, SECRET, NOW + 500, 60_000);
    assert.ok(verifyBillToken(rounded, SECRET, NOW + 60_999));
    assert.equal(verifyBillToken(rounded, SECRET, NOW + 61_000), null);
  });

  test('is refused under another secret, and a token cannot be made without the secret', () => {
    assert.equal(verifyBillToken(token, 'another-secret-0123456789abcdef', NOW), null);
    assert.notEqual(createBillToken(ELENA.id, SECRET, NOW, 60_000), createBillToken(ELENA.id, 'another-secret-0123456789abcdef', NOW, 60_000));
  });

  test('junk of every kind is refused and never throws', () => {
    const junk: unknown[] = ['', ' ', 'abc', '....', 'v1...', 'v1.a.b.c', 'v1..1.x', `v1.${parts[1]}.abc.${parts[3]}`, `v1.${parts[1]}.${'9'.repeat(30)}.${parts[3]}`, 'ünï.cödé.✓.✗', '\u0000', '%00', null, undefined, 7, {}, [], Symbol.iterator];
    for (const value of junk) assert.equal(verifyBillToken(value as string, SECRET, NOW), null, typeof value === 'symbol' ? 'symbol' : String(value));
    assert.equal(verifyBillToken(token, SECRET, Number.NaN), null);
  });

  test('a huge input is refused at once without being parsed, at 300 characters and above', () => {
    const big = 'v1.'.concat('A'.repeat(1_000_000));
    const started = performance.now();
    assert.equal(verifyBillToken(big, SECRET, NOW), null);
    assert.equal(verifyBillToken(`${token}${'.'.repeat(300)}`, SECRET, NOW), null);
    assert.ok(performance.now() - started < 50);
    const long = createBillToken('x'.repeat(300), SECRET, NOW, 60_000);
    assert.ok(long.length > 300);
    assert.equal(verifyBillToken(long, SECRET, NOW), null, 'a validly signed token over 300 characters is still refused');
  });

  test('every wrong signature of the right length takes the same path: a difference in the first or the last byte is refused alike', () => {
    const signature = Buffer.from(parts[3] ?? '', 'base64url');
    for (const index of [0, 15, 31]) {
      const wrong = Buffer.from(signature);
      wrong[index] = (wrong[index] ?? 0) ^ 0xff;
      assert.equal(verifyBillToken(rebuild({ 3: wrong.toString('base64url') }), SECRET, NOW), null, `byte ${index}`);
    }
  });

  test('a token made for another customer opens that customer and nobody else: the page trusts the token, never a query value', () => {
    const forTom = createBillToken(TOM.id, SECRET, NOW, 60_000);
    assert.deepEqual(verifyBillToken(forTom, SECRET, NOW), { customerId: TOM.id });
    assert.notDeepEqual(verifyBillToken(forTom, SECRET, NOW), { customerId: ELENA.id });
    assert.equal(verifyBillToken(rebuild({ 1: Buffer.from(TOM.id).toString('base64url') }), SECRET, NOW), null, 'Elena\'s signature does not carry over to Tom');
  });

  test('the key is its own: a signature made with the link secret directly does not verify', async () => {
    const { createHmac } = await import('node:crypto');
    const signed = parts.slice(0, 3).join('.');
    const direct = createHmac('sha256', SECRET).update(signed).digest('base64url');
    assert.equal(verifyBillToken(`${signed}.${direct}`, SECRET, NOW), null);
  });
});

describe('sampleBill', () => {
  test('Elena: first name and last initial, plan, last four of the account, the month and a due date 14 days on', () => {
    const bill = sampleBill(ELENA, NOW);
    assert.deepEqual(bill, {
      holder: 'Elena B.',
      planName: 'Fiber 500',
      accountEnding: '1735',
      statementDate: '2026-12-01',
      dueDate: '2026-12-15',
      lines: [
        { label: 'Fiber 500', amount: '64.99' },
        { label: 'Other charges and credits', amount: '19.21' },
      ],
      amountDue: '84.20',
    });
  });

  test('a balance below the plan charge shows the rest as a credit with a minus sign, and a zero balance is 0.00', () => {
    const bill = sampleBill(TOM, NOW);
    assert.deepEqual(bill.lines, [
      { label: 'Fiber Gigabit', amount: '59.99' },
      { label: 'Other charges and credits', amount: '-59.99' },
    ]);
    assert.equal(bill.amountDue, '0.00');
  });

  test('the plan table: Fiber 300, Fiber 500, Fiber 1 Gig, and the default for any other plan', () => {
    const priced = (plan: string) => sampleBill({ ...ELENA, plan, balanceDueCents: 0 }, NOW).lines[0]?.amount;
    assert.equal(priced('Fiber 300'), '49.99');
    assert.equal(priced('Fiber 500'), '64.99');
    assert.equal(priced('Fiber 1 Gig'), '79.99');
    assert.equal(priced('Something else'), '59.99');
  });

  test('the lines add up to the amount due, to the cent, for any balance', () => {
    for (const cents of [0, 1, 99, 100, 6499, 6500, 12345, 99999]) {
      const bill = sampleBill({ ...ELENA, balanceDueCents: cents }, NOW);
      const sum = bill.lines.reduce((total, line) => total + Math.round(Number(line.amount) * 100), 0);
      assert.equal(sum, cents, String(cents));
      assert.equal(bill.amountDue, (cents / 100).toFixed(2));
    }
  });

  test('the statement is the first day of the current UTC month and the due date follows across month ends', () => {
    const at = (year: number, month: number, day: number, hour = 0) => sampleBill(ELENA, Date.UTC(year, month, day, hour, 59, 59));
    assert.equal(at(2026, 11, 31, 23).statementDate, '2026-12-01');
    assert.equal(at(2027, 0, 1).statementDate, '2027-01-01');
    assert.equal(at(2027, 0, 1).dueDate, '2027-01-15');
    assert.equal(at(2027, 1, 20).dueDate, '2027-02-15');
    assert.equal(at(2028, 1, 29).statementDate, '2028-02-01');
  });

  test('a one word name has no initial', () => {
    assert.equal(sampleBill({ ...ELENA, name: 'Elena' }, NOW).holder, 'Elena');
    assert.equal(sampleBill({ ...ELENA, name: 'maria de la cruz' }, NOW).holder, 'maria C.');
  });

  test('holds no phone number, no full account number, no address and no internal id', () => {
    for (const customer of [ELENA, TOM] as CustomerRecord[]) {
      const text = JSON.stringify(sampleBill(customer, NOW));
      for (const secret of [customer.phone, customer.phone.slice(-10), customer.phone.slice(-7), customer.accountNumber, customer.accountNumber.slice(0, 6), customer.id, customer.outageArea, customer.name]) {
        assert.ok(!text.includes(secret), `${secret} is in the bill`);
      }
    }
  });
});

describe('linkBaseKind', () => {
  const kind = (linkBaseUrl: string) => linkBaseKind({ linkBaseUrl });

  test('an address on a name reserved for examples is example', () => {
    for (const url of ['https://help.brightline-fiber.example', 'https://example.com', 'https://www.example.com/help', 'https://example.org', 'https://a.b.example.net', 'https://site.test', 'https://x.invalid', 'https://EXAMPLE.COM']) {
      assert.equal(kind(url), 'example', url);
    }
  });

  test('localhost, 127.x, ::1 and local names are loopback', () => {
    for (const url of ['http://localhost:8080/help', 'http://127.0.0.1:3000', 'http://127.1.2.3', 'http://[::1]:8080', 'http://printer.local', 'https://app.localhost']) {
      assert.equal(kind(url), 'loopback', url);
    }
  });

  test('any other address is real, including one that only contains the word example', () => {
    for (const url of ['https://help.brightline.net', 'https://calls.mycompany.com/help', 'https://examples.io', 'https://myexample.com', 'https://notexample.org', 'http://203.0.113.9']) {
      assert.equal(kind(url), 'real', url);
    }
  });

  test('follows the config: the default is example, and a public address gives real', () => {
    assert.equal(linkBaseKind(loadConfig(testEnv())), 'example');
    assert.equal(linkBaseKind(loadConfig(testEnv({ PUBLIC_BASE_URL: 'https://calls.mycompany.com' }))), 'real');
    assert.equal(linkBaseKind(loadConfig(testEnv({ PUBLIC_BASE_URL: 'http://localhost:8080' }))), 'loopback');
  });
});
