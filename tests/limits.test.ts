import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { seedDemoCustomers } from '../src/customers';
import { HOUR_MS, Limits, MAX_SENDS_PER_CALL } from '../src/limits';
import type { Store } from '../src/store';
import { ELENA, TestClock, TOM } from './helpers';
import { openTestStore } from './store-open';

let clock: TestClock;
let limits: Limits;
let store: Store;

beforeEach(async () => {
  store = await openTestStore();
  await seedDemoCustomers(store);
  clock = new TestClock();
  limits = new Limits(store, { maxCodesPerCall: 3, maxCodesPerNumberPerHour: 3, maxLinksPerCall: 2, maxLinksPerNumberPerHour: 100, maxLookupFailuresPerHour: 10 }, clock.now);
});

describe('codes per call', () => {
  test('allows the configured number and refuses the next one', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await limits.claimCode('call_a', ELENA.id)).ok, true);
    assert.deepEqual(await limits.claimCode('call_a', ELENA.id), { ok: false, reason: 'call_codes' });
  });

  test('is counted per call, not across calls', async () => {
    for (let i = 0; i < 3; i++) await limits.claimCode('call_a', ELENA.id);
    assert.equal((await limits.claimCode('call_b', TOM.id)).ok, true);
  });

  test('does not expire with time, because a call ends long before a day', async () => {
    for (let i = 0; i < 3; i++) await limits.claimCode('call_a', ELENA.id);
    clock.advance(10 * HOUR_MS);
    assert.equal((await limits.claimCode('call_a', ELENA.id)).ok, false);
  });
});

describe('codes per number per hour', () => {
  test('counts across calls and names the number limit', async () => {
    await limits.claimCode('call_a', ELENA.id);
    await limits.claimCode('call_a', ELENA.id);
    await limits.claimCode('call_b', ELENA.id);
    assert.deepEqual(await limits.claimCode('call_c', ELENA.id), { ok: false, reason: 'number_codes' });
    assert.equal((await limits.claimCode('call_c', TOM.id)).ok, true, 'another number is not affected');
  });

  test('opens again once the oldest claim is an hour old', async () => {
    await limits.claimCode('call_a', ELENA.id);
    clock.advance(20 * 60_000);
    await limits.claimCode('call_b', ELENA.id);
    await limits.claimCode('call_c', ELENA.id);
    assert.equal((await limits.claimCode('call_d', ELENA.id)).ok, false);
    clock.advance(40 * 60_000 - 1);
    assert.equal((await limits.claimCode('call_d', ELENA.id)).ok, false, 'one millisecond before the hour');
    clock.advance(1);
    assert.equal((await limits.claimCode('call_d', ELENA.id)).ok, true);
    assert.equal((await limits.claimCode('call_e', ELENA.id)).ok, false, 'only one place was freed');
  });

  test('a refused claim does not use up a place on the call counter', async () => {
    for (const call of ['call_a', 'call_b', 'call_c']) await limits.claimCode(call, ELENA.id);
    assert.equal((await limits.claimCode('call_d', ELENA.id)).ok, false);
    clock.advance(HOUR_MS);
    for (let i = 0; i < 3; i++) assert.equal((await limits.claimCode('call_d', ELENA.id)).ok, true, `claim ${i + 1} after the hour`);
  });
});

describe('links per call', () => {
  test('allows the configured number and refuses the next one', async () => {
    assert.equal((await limits.claimLink('call_a', ELENA.id)).ok, true);
    assert.equal((await limits.claimLink('call_a', ELENA.id)).ok, true);
    assert.deepEqual(await limits.claimLink('call_a', ELENA.id), { ok: false, reason: 'call_links' });
    assert.equal((await limits.claimLink('call_b', ELENA.id)).ok, true);
  });
});

describe('release', () => {
  test('a text that never went out gives its code and link places back', async () => {
    const code = await limits.claimCode('call_a', ELENA.id);
    assert.ok(code.ok);
    if (code.ok) await limits.release(code.claim);
    for (let i = 0; i < 3; i++) assert.equal((await limits.claimCode('call_a', ELENA.id)).ok, true);
    assert.equal((await limits.claimCode('call_a', ELENA.id)).ok, false);
  });

  test('every send still counts toward a ceiling, so failures cannot loop forever', async () => {
    for (let i = 0; i < MAX_SENDS_PER_CALL; i++) {
      const claim = await limits.claimLink('call_a', ELENA.id);
      if (claim.ok) await limits.release(claim.claim);
      assert.equal(claim.ok, true, `send ${i + 1}`);
    }
    assert.deepEqual(await limits.claimLink('call_a', ELENA.id), { ok: false, reason: 'call_sends' });
  });
});

describe('links per number per hour', () => {
  test('counts across calls, names the number limit, and opens again after the hour', async () => {
    const tight = new Limits(store, { maxCodesPerCall: 3, maxCodesPerNumberPerHour: 3, maxLinksPerCall: 3, maxLinksPerNumberPerHour: 4, maxLookupFailuresPerHour: 10 }, clock.now);
    for (const call of ['call_a', 'call_a', 'call_b', 'call_c']) assert.equal((await tight.claimLink(call, ELENA.id)).ok, true, call);
    assert.deepEqual(await tight.claimLink('call_d', ELENA.id), { ok: false, reason: 'number_links' });
    assert.equal((await tight.claimLink('call_d', TOM.id)).ok, true, 'another number is not affected');
    clock.advance(HOUR_MS - 1);
    assert.equal((await tight.claimLink('call_d', ELENA.id)).ok, false, 'one millisecond before the hour');
    clock.advance(1);
    assert.equal((await tight.claimLink('call_d', ELENA.id)).ok, true);
  });

  test('a link text that never went out gives its place back', async () => {
    const tight = new Limits(store, { maxCodesPerCall: 3, maxCodesPerNumberPerHour: 3, maxLinksPerCall: 3, maxLinksPerNumberPerHour: 1, maxLookupFailuresPerHour: 10 }, clock.now);
    const claim = await tight.claimLink('call_a', ELENA.id);
    if (claim.ok) await tight.release(claim.claim);
    assert.equal((await tight.claimLink('call_b', ELENA.id)).ok, true);
  });
});

describe('failed account lookups', () => {
  const phone = '+14155559999';
  const fail = async (times: number, from: string | null = phone) => {
    for (let i = 0; i < times; i++) await limits.recordLookupFailure(from);
  };

  test('a caller number is blocked after its hourly limit, and allowed again after the hour', async () => {
    assert.equal(await limits.lookupAllowed(phone), true);
    await fail(9);
    assert.equal(await limits.lookupAllowed(phone), true);
    await fail(1);
    assert.equal(await limits.lookupAllowed(phone), false);
    assert.equal(await limits.lookupAllowed('+14155558888'), true, 'another caller number has its own count');
    clock.advance(HOUR_MS - 1);
    assert.equal(await limits.lookupAllowed(phone), false);
    clock.advance(1);
    assert.equal(await limits.lookupAllowed(phone), true);
  });

  test('calls with no caller number share one count', async () => {
    await fail(10, null);
    assert.equal(await limits.lookupAllowed(null), false);
    assert.equal(await limits.lookupAllowed(phone), true);
  });

  test('all callers together are capped too, so many numbers cannot test account numbers without end', async () => {
    for (let i = 0; i < 5; i++) await fail(9, `+1415555000${i}`);
    assert.equal(await limits.lookupAllowed(phone), true, 'each number is under its own limit');
    await fail(5, '+14155550005');
    assert.equal(await limits.lookupAllowed(phone), false, '50 failures across callers reached the global limit');
    clock.advance(HOUR_MS);
    assert.equal(await limits.lookupAllowed(phone), true);
  });

  test('the table holds no caller number', async () => {
    await fail(1);
    assert.equal(await store.countRates(`lookup-fail:${phone}`, HOUR_MS, clock.now()), 0);
    assert.equal(await store.countRates('lookup-fail:all', HOUR_MS, clock.now()), 1);
  });
});
