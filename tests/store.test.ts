import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import { DEMO_CUSTOMERS, seedDemoCustomers } from '../src/customers';
import { openStore } from '../src/open-store';
import type { Store } from '../src/store';
import { ELENA, TOM } from './helpers';
import { openTestStore, POSTGRES_URL, rawRows, reopenTestStore } from './store-open';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
let store: Store;

beforeEach(async () => {
  store = await openTestStore();
  await seedDemoCustomers(store);
  await await store.startCall({ id: 'call_a', sessionId: 'sess_a', callerMasked: '+1415***0111' }, NOW);
});
afterEach(() => store.close());

const text = (key: string, kind: 'code' | 'link' = 'code') => ({ callId: 'call_a', kind, linkKind: kind === 'link' ? 'bill' : null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: key });

describe('customers', () => {
  test('seeding twice keeps four customers and finds them by phone and account number', async () => {
    await seedDemoCustomers(store);
    assert.equal((await store.listCustomers()).length, DEMO_CUSTOMERS.length);
    assert.equal((await store.findCustomerByPhone(ELENA.phone))?.name, 'Elena Brooks');
    assert.equal((await store.findCustomerByAccount(ELENA.accountNumber))?.id, ELENA.id);
    assert.equal(await store.findCustomerByPhone('+14155559999'), null);
  });

  test('every demo number is in the 555 01xx block', async () => {
    for (const customer of DEMO_CUSTOMERS) assert.match(customer.phone, /^\+141555501\d\d$/);
  });
});

describe('calls', () => {
  test('a second start for the same call changes nothing, and the first end wins', async () => {
    await store.startCall({ id: 'call_a', sessionId: 'sess_other', callerMasked: null }, NOW + 5);
    await store.endCall('call_a', 'caller_hangup', NOW + 1000);
    await store.endCall('call_a', 'agent_hung_up', NOW + 2000);
    const call = await store.getCall('call_a');
    assert.equal(call?.sessionId, 'sess_a');
    assert.equal(call?.endReason, 'caller_hangup');
    assert.equal(call?.endedAt, new Date(NOW + 1000).toISOString());
  });

  test('getCall returns the timeline in order and the texts of the call', async () => {
    await store.addEvent('call_a', 'call_started', {}, NOW);
    await store.addEvent('call_a', 'identified', { by: 'caller_id' }, NOW + 10);
    await store.beginText(text('mcm-call_a-code-1'), NOW + 20);
    const call = await store.getCall('call_a');
    assert.deepEqual(call?.events.map((event) => event.kind), ['call_started', 'identified']);
    assert.deepEqual(call?.events[1]?.detail, { by: 'caller_id' });
    assert.equal(call?.texts.length, 1);
    assert.equal(call?.texts[0]?.toMasked, '+1415***0111');
    assert.equal(await store.getCall('missing'), null);
  });

  test('a long digit run in an event detail is redacted before it is saved', async () => {
    await store.addEvent('call_a', 'note', { said: 'the code is 482915 and the account 40281735', nested: { list: ['1234567'] } }, NOW);
    const detail = JSON.stringify((await store.getCall('call_a'))?.events[0]?.detail);
    assert.ok(!/\d{5}/.test(detail), detail);
  });

  test('an event for a call that does not exist is refused by the foreign key', async () => {
    await assert.rejects(store.addEvent('call_missing', 'x', {}, NOW));
  });

  test('listCalls returns the newest first and pages', async () => {
    await store.startCall({ id: 'call_b', sessionId: 'sess_b', callerMasked: null }, NOW + 1000);
    await store.startCall({ id: 'call_c', sessionId: 'sess_c', callerMasked: null }, NOW + 2000);
    assert.deepEqual((await store.listCalls()).map((call) => call.id), ['call_c', 'call_b', 'call_a']);
    assert.deepEqual((await store.listCalls({ limit: 1, offset: 1 })).map((call) => call.id), ['call_b']);
  });

  test('the summary counts calls, flags and transfers', async () => {
    await store.startCall({ id: 'call_b', sessionId: 'sess_b', callerMasked: null }, NOW - 3 * 86_400_000);
    await store.flagCall('call_a', 'too many wrong codes');
    await store.markTransferred('call_a');
    await store.endCall('call_b', 'caller_hangup', NOW);
    const summary = await store.summary(NOW);
    assert.equal(summary.calls, 2);
    assert.equal(summary.callsLast24h, 1);
    assert.equal(summary.activeCalls, 1);
    assert.equal(summary.transferred, 1);
    assert.equal(summary.flagged, 1);
  });
});

describe('codes', () => {
  const issue = (hash: string, expiresAt = NOW + 300_000) => store.issueCode({ callId: 'call_a', customerId: ELENA.id, hash, expiresAt }, NOW);

  test('issuing a code retires the active one, so a call has one active code', async () => {
    const first = await issue('aa');
    const second = await issue('bb');
    assert.notEqual(first, second);
    assert.equal((await store.latestCode('call_a'))?.id, second);
    assert.equal(await store.transitionCode(first, 'active', 'used'), false);
    assert.equal(await store.transitionCode(second, 'active', 'used'), true);
    assert.equal(await store.hasUsedCode('call_a', ELENA.id), true);
  });

  test('a transition only applies once and a wrong attempt counts only on an active code', async () => {
    const id = await issue('aa');
    assert.equal(await store.bumpCodeAttempts(id), 1);
    assert.equal(await store.bumpCodeAttempts(id), 2);
    assert.equal(await store.transitionCode(id, 'active', 'locked'), true);
    assert.equal(await store.transitionCode(id, 'active', 'locked'), false);
    assert.equal(await store.bumpCodeAttempts(id), null);
  });

  test('a voided code is not the latest code', async () => {
    const id = await issue('aa');
    await store.transitionCode(id, 'active', 'void');
    assert.equal(await store.latestCode('call_a'), null);
  });
});

describe('rate claims', () => {
  test('all requests are counted together or not at all', async () => {
    const requests = [
      { key: 'call-code:x', limit: 1, windowMs: null },
      { key: 'num-code:y', limit: 5, windowMs: 3_600_000 },
    ];
    const first = await store.claimRates(requests, NOW);
    assert.equal(first.ok, true);
    const second = await store.claimRates(requests, NOW + 1);
    assert.deepEqual(second, { ok: false, key: 'call-code:x' });
    const third = await store.claimRates([{ key: 'num-code:y', limit: 2, windowMs: 3_600_000 }], NOW + 2);
    assert.equal(third.ok, true, 'the refused claim did not use up a place on the other key');
    const fourth = await store.claimRates([{ key: 'num-code:y', limit: 2, windowMs: 3_600_000 }], NOW + 3);
    assert.equal(fourth.ok, false);
  });

  test('a windowed claim frees its place when the window passes, and release gives a place back', async () => {
    const request = { key: 'num-code:y', limit: 1, windowMs: 1000 };
    const claim = await store.claimRates([request], NOW);
    assert.equal((await store.claimRates([request], NOW + 999)).ok, false);
    assert.equal((await store.claimRates([request], NOW + 1001)).ok, true);
    if (claim.ok) await store.releaseRates(claim.ids);
    assert.equal((await store.claimRates([{ ...request, limit: 2 }], NOW + 1002)).ok, true);
  });
});

describe('texts', () => {
  test('the idempotency key is unique: a repeat counts an attempt on the same row', async () => {
    const first = await store.beginText(text('mcm-call_a-code-1'), NOW);
    const again = await store.beginText(text('mcm-call_a-code-1'), NOW + 10);
    assert.equal(again.id, first.id);
    assert.equal(again.attempts, 2);
    assert.equal((await store.getCall('call_a'))?.texts.length, 1);
  });

  test('countTexts counts by kind and link kind', async () => {
    await store.beginText(text('k1'), NOW);
    await store.beginText(text('k2'), NOW);
    await store.beginText(text('k3', 'link'), NOW);
    assert.equal(await store.countTexts('call_a', 'code', null), 2);
    assert.equal(await store.countTexts('call_a', 'link', 'bill'), 1);
    assert.equal(await store.countTexts('call_a', 'link', 'outage_status'), 0);
  });

  test('getText returns one row by its id, as in the call detail, and null for an unknown id', async () => {
    const row = await store.beginText(text('k1'), NOW);
    assert.deepEqual(await store.getText(row.id), (await store.getCall('call_a'))?.texts[0]);
    assert.equal(await store.getText(row.id + 100), null);
  });

  test('delivery statuses move forward and never back', async () => {
    await store.beginText(text('k1'), NOW);
    await store.finishText('k1', { status: 'accepted', messageId: 'msg_1' });
    assert.equal(await store.recordTextStatus('msg_1', 'delivered', 0.01, null), true);
    assert.equal(await store.recordTextStatus('msg_1', 'sent', null, null), true);
    const row = (await store.getCall('call_a'))?.texts[0];
    assert.equal(row?.status, 'delivered');
    assert.equal(row?.price, 0.01);
    assert.equal(await store.recordTextStatus('msg_unknown', 'delivered', null, null), false);
  });

  test('a failure reason from Sent is kept', async () => {
    await store.beginText(text('k1'), NOW);
    await store.finishText('k1', { status: 'accepted', messageId: 'msg_1' });
    await store.recordTextStatus('msg_1', 'failed', null, 'DELIVERY_004: sender not active');
    const row = (await store.getCall('call_a'))?.texts[0];
    assert.equal(row?.status, 'failed');
    assert.equal(row?.reason, 'DELIVERY_004: sender not active');
    assert.equal((await store.summary(NOW)).textsFailed, 1);
  });
});

describe('webhook events', () => {
  test('an event id is claimed once', async () => {
    assert.equal(await store.claimWebhookEvent('evt_1', NOW), true);
    assert.equal(await store.claimWebhookEvent('evt_1', NOW + 1), false);
    assert.equal(await store.claimWebhookEvent('evt_2', NOW + 1), true);
  });

  test('a released event id can be claimed again without releasing other events', async () => {
    await store.claimWebhookEvent('evt_retry', NOW);
    await store.claimWebhookEvent('evt_keep', NOW);
    await store.releaseWebhookEvent('evt_retry');
    await store.releaseWebhookEvent('evt_retry');
    await store.releaseWebhookEvent('evt_absent');
    assert.equal(await store.claimWebhookEvent('evt_retry', NOW + 1), true);
    assert.equal(await store.claimWebhookEvent('evt_retry', NOW + 2), false);
    assert.equal(await store.claimWebhookEvent('evt_keep', NOW + 2), false);
  });

  test('old claims and rate rows are pruned after a day', async () => {
    await store.claimWebhookEvent('evt_old', NOW - 2 * 86_400_000);
    await store.claimRates([{ key: 'k', limit: 1, windowMs: null }], NOW - 2 * 86_400_000);
    await store.prune(NOW);
    assert.equal(await store.claimWebhookEvent('evt_old', NOW), true);
    assert.equal((await store.claimRates([{ key: 'k', limit: 1, windowMs: null }], NOW)).ok, true);
  });
});

describe('a database file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcm-store-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('creates missing folders and keeps data across a reopen', async () => {
    const path = join(dir, 'nested', 'app.db');
    const first = await reopenTestStore(path);
    await seedDemoCustomers(first);
    await first.startCall({ id: 'call_x', sessionId: 's', callerMasked: null }, NOW);
    await first.close();
    const second = await reopenTestStore(path);
    assert.equal((await second.getCall('call_x'))?.id, 'call_x');
    assert.equal((await second.listCustomers()).length, DEMO_CUSTOMERS.length);
    await second.close();
  });
});

describe('customers that are no longer listed', () => {
  test('replaceCustomers makes only the listed customers reachable, and a later list brings one back', async () => {
    await store.replaceCustomers([ELENA]);
    assert.deepEqual((await store.listCustomers()).map((customer) => customer.id), [ELENA.id]);
    assert.equal(await store.findCustomerByPhone(TOM.phone), null);
    assert.equal(await store.findCustomerByAccount(TOM.accountNumber), null);
    assert.equal(await store.getCustomer(TOM.id), null);
    await store.replaceCustomers([TOM, ELENA]);
    assert.equal((await store.findCustomerByPhone(TOM.phone))?.id, TOM.id);
  });

  test('a phone number and an account number can move to another customer, and two customers can swap numbers', async () => {
    await store.replaceCustomers([{ ...ELENA, id: 'cus_moved', name: 'Elena Moved' }]);
    assert.equal((await store.findCustomerByPhone(ELENA.phone))?.id, 'cus_moved');
    assert.equal((await store.findCustomerByAccount(ELENA.accountNumber))?.id, 'cus_moved');
    await store.replaceCustomers([{ ...ELENA, phone: TOM.phone }, { ...TOM, phone: ELENA.phone }]);
    assert.equal((await store.findCustomerByPhone(TOM.phone))?.id, ELENA.id);
    assert.equal((await store.findCustomerByPhone(ELENA.phone))?.id, TOM.id);
  });

  test('a call keeps the name of a customer who was removed', async () => {
    await store.setCallCustomer('call_a', ELENA.id);
    await store.replaceCustomers([TOM]);
    assert.equal((await store.getCall('call_a'))?.customerName, 'Elena Brooks');
  });

  test('a database from before the active, seq and n columns is upgraded in place and keeps its data', { skip: POSTGRES_URL !== '' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcm-upgrade-'));
    try {
      const path = join(dir, 'old.db');
      const raw = new Database(path);
      raw.exec(`CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL, account_number TEXT NOT NULL UNIQUE, phone TEXT NOT NULL UNIQUE,
        plan TEXT NOT NULL, outage_area TEXT NOT NULL, outage_active INTEGER NOT NULL, balance_due_cents INTEGER NOT NULL)`);
      raw.exec(`CREATE TABLE calls (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, caller_masked TEXT, customer_id TEXT REFERENCES customers (id),
        started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, state TEXT NOT NULL DEFAULT 'greeting', transferred INTEGER NOT NULL DEFAULT 0, flagged_reason TEXT)`);
      raw.exec(`CREATE TABLE codes (id TEXT PRIMARY KEY, call_id TEXT NOT NULL REFERENCES calls (id) ON DELETE CASCADE, customer_id TEXT NOT NULL REFERENCES customers (id),
        hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, created_at INTEGER NOT NULL)`);
      raw.prepare('INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(ELENA.id, ELENA.name, ELENA.accountNumber, ELENA.phone, ELENA.plan, ELENA.outageArea, 1, 8420);
      const insertCall = raw.prepare("INSERT INTO calls (id, session_id, caller_masked, started_at) VALUES (?, ?, NULL, ?)");
      insertCall.run('call_old1', 's1', NOW);
      insertCall.run('call_old2', 's2', NOW + 1000);
      const insertCode = raw.prepare('INSERT INTO codes VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
      insertCode.run('code_old1', 'call_old1', ELENA.id, 'aa', NOW + 300_000, 'superseded', NOW);
      insertCode.run('code_old2', 'call_old1', ELENA.id, 'bb', NOW + 300_000, 'active', NOW);
      raw.close();

      const upgraded = await openStore(path);
      assert.equal((await upgraded.findCustomerByPhone(ELENA.phone))?.name, 'Elena Brooks');
      assert.deepEqual((await upgraded.listCalls()).map((call) => call.id), ['call_old2', 'call_old1']);
      assert.equal((await upgraded.latestCode('call_old1'))?.id, 'code_old2');
      const seqs = await rawRows<{ seq: number }>(upgraded, 'SELECT seq FROM calls ORDER BY id');
      assert.ok(seqs.every((row) => Number(row.seq) > 0), 'old calls got a sequence number');
      const ns = await rawRows<{ n: number }>(upgraded, 'SELECT n FROM codes ORDER BY id');
      assert.ok(ns.every((row) => Number(row.n) > 0), 'old codes got a sequence number');
      await upgraded.startCall({ id: 'call_new', sessionId: 's3', callerMasked: null }, NOW);
      const newSeq = await rawRows<{ seq: number }>(upgraded, "SELECT seq FROM calls WHERE id = 'call_new'");
      assert.ok(Number(newSeq[0]?.seq) > Math.max(...seqs.map((row) => Number(row.seq))), 'a new call gets a later sequence number');
      await upgraded.replaceCustomers([]);
      assert.equal(await upgraded.findCustomerByPhone(ELENA.phone), null);
      await upgraded.close();
      const again = await openStore(path);
      assert.equal((await again.listCustomers()).length, 0, 'a second open does not try to add the columns again');
      await again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('codes bound to a customer and a call', () => {
  const issueFor = (hash: string, customerId = ELENA.id) => store.issueCode({ callId: 'call_a', customerId, hash, expiresAt: NOW + 300_000 }, NOW);

  test('a used code counts only for the customer it was issued for', async () => {
    await store.transitionCode(await issueFor('aa'), 'active', 'used');
    assert.equal(await store.hasUsedCode('call_a', ELENA.id), true);
    assert.equal(await store.hasUsedCode('call_a', TOM.id), false);
  });

  test('wrong attempts add up over every code of the call', async () => {
    const first = await issueFor('aa');
    await store.bumpCodeAttempts(first);
    await store.bumpCodeAttempts(first);
    const second = await issueFor('bb');
    await store.bumpCodeAttempts(second);
    assert.equal(await store.callAttempts('call_a'), 3);
    assert.equal(await store.callAttempts('call_other'), 0);
  });

  test('voiding a code brings back the one it replaced, and voiding twice does nothing', async () => {
    const first = await issueFor('aa');
    const second = await issueFor('bb');
    assert.equal(await store.voidCode(second), true);
    assert.equal((await store.latestCode('call_a'))?.id, first);
    assert.equal((await store.latestCode('call_a'))?.status, 'active');
    assert.equal(await store.voidCode(second), false);
    assert.equal(await store.voidCode(first), true);
    assert.equal(await store.latestCode('call_a'), null);
  });
});

describe('failure reasons', () => {
  test('long digit runs are redacted before a reason is stored, from a send and from a webhook', async () => {
    await store.beginText(text('k1'), NOW);
    await store.finishText('k1', { status: 'failed', reason: 'VALIDATION_008: bad value 482915' });
    assert.equal((await store.getCall('call_a'))?.texts[0]?.reason, 'VALIDATION_008: bad value [digits]');
    await store.beginText(text('k2'), NOW);
    await store.finishText('k2', { status: 'accepted', messageId: 'msg_2' });
    await store.recordTextStatus('msg_2', 'failed', null, 'rejected: code 482915 is not allowed');
    assert.equal((await store.getCall('call_a'))?.texts[1]?.reason, 'rejected: code [digits] is not allowed');
  });
});
