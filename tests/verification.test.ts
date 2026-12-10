import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { seedDemoCustomers } from '../src/customers';
import type { Store } from '../src/store';
import { codeHash, Verification } from '../src/verification';
import { ELENA, TestClock, TOM } from './helpers';
import { openTestStore, rawRows } from './store-open';

const PEPPER = 'pepper-for-tests-0123456789';
const TTL = 5 * 60_000;

let store: Store;
let clock: TestClock;
let verification: Verification;
let nextRandom: number[];

beforeEach(async () => {
  store = await openTestStore();
  await seedDemoCustomers(store);
  clock = new TestClock();
  nextRandom = [];
  verification = new Verification(store, { pepper: PEPPER, ttlMs: TTL, maxAttempts: 3, randomInt: (min, max) => nextRandom.shift() ?? Math.min(max - 1, min + 482915) }, clock.now);
  await store.startCall({ id: 'call_1', sessionId: 's1', callerMasked: null }, clock.now());
  await store.startCall({ id: 'call_2', sessionId: 's2', callerMasked: null }, clock.now());
});
afterEach(() => store.close());

const issue = async (callId = 'call_1') => {
  const result = await verification.issue(callId, ELENA.id);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('not issued');
  return result.issued;
};

describe('issue', () => {
  test('makes a 6 digit code, keeping leading zeros, from crypto.randomInt by default', async () => {
    nextRandom = [7];
    assert.equal((await issue()).code, '000007');
    const real = new Verification(store, { pepper: PEPPER, ttlMs: TTL, maxAttempts: 3 }, clock.now);
    for (let i = 0; i < 20; i++) {
      const result = await real.issue('call_2', ELENA.id);
      assert.ok(result.ok && /^\d{6}$/.test(result.issued.code));
    }
  });

  test('stores only an HMAC: the code appears nowhere in the database', async () => {
    const { code } = await issue();
    await verification.check('call_1', '111111');
    for (const name of ['customers', 'calls', 'call_events', 'codes', 'texts', 'rate_events', 'webhook_events']) {
      const dump = JSON.stringify(await rawRows(store, `SELECT * FROM ${name}`));
      assert.ok(!dump.includes(code), `the code is in table ${name}`);
    }
    const [row] = await rawRows<{ hash: string }>(store, 'SELECT hash FROM codes');
    assert.equal(row?.hash, codeHash(PEPPER, 'call_1', ELENA.id, code));
    assert.notEqual(row?.hash, codeHash('another pepper 0123456789', 'call_1', ELENA.id, code));
    assert.notEqual(row?.hash, codeHash(PEPPER, 'call_2', ELENA.id, code));
  });

  test('a new code makes the earlier one stop working', async () => {
    nextRandom = [111111, 222222];
    const first = await issue();
    const second = await issue();
    assert.deepEqual(await verification.check('call_1', first.code), { kind: 'wrong', attemptsLeft: 2 });
    assert.deepEqual(await verification.check('call_1', second.code), { kind: 'verified' });
  });

  test('the code expires after 5 minutes', async () => {
    const { code, expiresAt } = await issue();
    assert.equal(expiresAt, clock.now() + TTL);
    clock.advance(TTL - 1);
    assert.deepEqual(await verification.check('call_1', '000000'), { kind: 'wrong', attemptsLeft: 2 });
    clock.advance(1);
    assert.deepEqual(await verification.check('call_1', code), { kind: 'expired' });
    assert.deepEqual(await verification.check('call_1', code), { kind: 'expired' });
    assert.equal(await verification.isVerified('call_1', ELENA.id), false);
  });

  test('is refused after a lockout and after a success, so a call cannot farm codes', async () => {
    await issue();
    for (let i = 0; i < 3; i++) await verification.check('call_1', '000000');
    assert.deepEqual(await verification.issue('call_1', ELENA.id), { ok: false, reason: 'locked' });

    const { code } = await issue('call_2');
    await verification.check('call_2', code);
    assert.deepEqual(await verification.issue('call_2', ELENA.id), { ok: false, reason: 'verified' });
  });

  test('a voided code does not count and cannot be guessed', async () => {
    const { codeId, code } = await issue();
    await verification.void(codeId);
    assert.deepEqual(await verification.check('call_1', code), { kind: 'none' });
  });
});

describe('check', () => {
  test('is none when no code was issued', async () => {
    assert.deepEqual(await verification.check('call_1', '123456'), { kind: 'none' });
  });

  test('accepts the right digits and marks the call verified', async () => {
    const { code } = await issue();
    assert.equal(await verification.isVerified('call_1', ELENA.id), false);
    assert.deepEqual(await verification.check('call_1', code), { kind: 'verified' });
    assert.equal(await verification.isVerified('call_1', ELENA.id), true);
    assert.equal(await verification.isVerified('call_2', ELENA.id), false);
  });

  test('a code works once', async () => {
    const { code } = await issue();
    await verification.check('call_1', code);
    assert.deepEqual(await verification.check('call_1', code), { kind: 'none' });
  });

  test('counts wrong tries down and locks on the third, even for the right code afterwards', async () => {
    const { code } = await issue();
    assert.deepEqual(await verification.check('call_1', '000000'), { kind: 'wrong', attemptsLeft: 2 });
    assert.deepEqual(await verification.check('call_1', '000001'), { kind: 'wrong', attemptsLeft: 1 });
    assert.deepEqual(await verification.check('call_1', '000002'), { kind: 'locked' });
    assert.deepEqual(await verification.check('call_1', code), { kind: 'locked' });
    assert.equal(await verification.isLocked('call_1'), true);
    assert.equal(await verification.isVerified('call_1', ELENA.id), false);
  });

  test('a code for one call does not verify another call', async () => {
    nextRandom = [111111, 222222];
    const { code } = await issue('call_1');
    await issue('call_2');
    assert.deepEqual(await verification.check('call_2', code), { kind: 'wrong', attemptsLeft: 2 });
  });

  test('digits of the wrong length are a wrong try, not an error', async () => {
    await issue();
    assert.deepEqual(await verification.check('call_1', '12'), { kind: 'wrong', attemptsLeft: 2 });
    assert.deepEqual(await verification.check('call_1', ''), { kind: 'wrong', attemptsLeft: 1 });
  });
});

describe('attempts per call', () => {
  test('wrong readings add up over every code the call was sent, so a resend does not reset the budget', async () => {
    nextRandom = [111111, 222222];
    await issue();
    assert.deepEqual(await verification.check('call_1', '000000'), { kind: 'wrong', attemptsLeft: 2 });
    assert.deepEqual(await verification.check('call_1', '000001'), { kind: 'wrong', attemptsLeft: 1 });
    const second = await issue();
    assert.deepEqual(await verification.check('call_1', '000002'), { kind: 'locked' });
    assert.deepEqual(await verification.check('call_1', second.code), { kind: 'locked' });
    assert.deepEqual(await verification.issue('call_1', ELENA.id), { ok: false, reason: 'locked' });
  });
});

describe('verified for one customer', () => {
  test('a used code verifies the customer it was issued for and nobody else on the same call', async () => {
    const { code } = await issue();
    await verification.check('call_1', code);
    assert.equal(await verification.isVerified('call_1', ELENA.id), true);
    assert.equal(await verification.isVerified('call_1', TOM.id), false);
  });

  test('another customer on a verified call can still be sent a code, which must then be read back', async () => {
    const { code } = await issue();
    await verification.check('call_1', code);
    const other = await verification.issue('call_1', TOM.id);
    assert.equal(other.ok, true);
    assert.equal(await verification.isVerified('call_1', TOM.id), false);
  });
});

describe('void', () => {
  test('a code that was replaced by one whose text failed works again', async () => {
    nextRandom = [111111, 222222];
    const first = await issue();
    const second = await issue();
    await verification.void(second.codeId);
    assert.deepEqual(await verification.check('call_1', second.code), { kind: 'wrong', attemptsLeft: 2 });
    assert.deepEqual(await verification.check('call_1', first.code), { kind: 'verified' });
  });
});
