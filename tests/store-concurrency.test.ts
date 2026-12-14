/**
 * What the store promises when many clients use it at once, and what happens to a database made by an older version.
 * The same file runs on SQLite in memory and, when TEST_DATABASE_URL is set, on Postgres.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import pg from 'pg';
import { DEMO_CUSTOMERS } from '../src/customers';
import { PostgresStore } from '../src/postgres-store';
import { SqliteStore } from '../src/sqlite-store';
import type { CustomerRecord, Store } from '../src/store';
import { openTestStore, POSTGRES_URL, rawRows } from './store-open';

const [ELENA, TOM, DANA] = DEMO_CUSTOMERS as [CustomerRecord, CustomerRecord, CustomerRecord];
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

let store: Store;
const scratch: string[] = [];

beforeEach(async () => {
  store = await openTestStore();
  await store.replaceCustomers([...DEMO_CUSTOMERS]);
});

afterEach(async () => {
  await store.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const startCalls = (...ids: string[]) => Promise.all(ids.map((id) => store.startCall({ id, sessionId: `s_${id}`, callerMasked: null }, NOW)));
const issue = (callId: string, hash: string) => store.issueCode({ callId, customerId: ELENA.id, hash, expiresAt: NOW + 300_000 }, NOW);

describe('codes under concurrent clients', () => {
  test('two clients issuing a code for the same call: both succeed, one code is active and the other superseded', async () => {
    await startCalls('call_a');
    const ids = await Promise.all([issue('call_a', 'h1'), issue('call_a', 'h2'), issue('call_a', 'h3')]);
    assert.equal(new Set(ids).size, 3);
    const rows = await rawRows<{ status: string }>(store, 'SELECT status FROM codes WHERE call_id = ?', ['call_a']);
    assert.deepEqual(rows.map((row) => row.status).sort(), ['active', 'superseded', 'superseded']);
    assert.equal((await store.latestCode('call_a'))?.status, 'active');
  });

  test('codes of different calls do not wait on each other and each call keeps one active code', async () => {
    await startCalls('call_b', 'call_c');
    await Promise.all([issue('call_b', 'h1'), issue('call_c', 'h1'), issue('call_b', 'h2'), issue('call_c', 'h2')]);
    const rows = await rawRows<{ call_id: string; n: number }>(store, "SELECT call_id, COUNT(*) AS n FROM codes WHERE status = 'active' GROUP BY call_id ORDER BY call_id");
    assert.deepEqual(rows.map((row) => [row.call_id, Number(row.n)]), [['call_b', 1], ['call_c', 1]]);
  });

  test('the same transition from several clients succeeds for one only', async () => {
    await startCalls('call_d');
    const id = await issue('call_d', 'h1');
    const results = await Promise.all([1, 2, 3, 4].map(() => store.transitionCode(id, 'active', 'used')));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await store.latestCode('call_d'))?.status, 'used');
  });

  test('wrong attempts from several clients are all counted, each with its own number', async () => {
    await startCalls('call_e');
    const id = await issue('call_e', 'h1');
    const counts = await Promise.all([1, 2, 3, 4, 5].map(() => store.bumpCodeAttempts(id)));
    assert.deepEqual([...counts].sort(), [1, 2, 3, 4, 5]);
    assert.equal(await store.callAttempts('call_e'), 5);
    assert.equal(await store.transitionCode(id, 'active', 'locked'), true);
    assert.equal(await store.bumpCodeAttempts(id), null, 'a code that is no longer active takes no more attempts');
  });

  test('voiding the newest code brings the one it replaced back, even when the codes were made at the same millisecond', async () => {
    await startCalls('call_f');
    const first = await issue('call_f', 'h1');
    const second = await issue('call_f', 'h2');
    assert.equal(await store.voidCode(second), true);
    const latest = await store.latestCode('call_f');
    assert.equal(latest?.id, first);
    assert.equal(latest?.status, 'active');
    assert.equal(await store.voidCode(second), false, 'a void code cannot be voided again');
  });
});

describe('webhook events, idempotency keys and limit counters under concurrent clients', () => {
  test('the same webhook event id from several clients is new once', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => store.claimWebhookEvent('evt_same', NOW)));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await store.claimWebhookEvent('evt_other', NOW), true);
  });

  test('the same idempotency key from several clients makes one text row and counts every attempt', async () => {
    await startCalls('call_g');
    const input = { callId: 'call_g', kind: 'code' as const, linkKind: null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: 'mcm-call_g-code-1' };
    const rows = await Promise.all(Array.from({ length: 5 }, () => store.beginText(input, NOW)));
    assert.equal(new Set(rows.map((row) => row.id)).size, 1);
    const stored = await rawRows<{ attempts: number }>(store, 'SELECT attempts FROM texts WHERE call_id = ?', ['call_g']);
    assert.equal(stored.length, 1);
    assert.equal(Number(stored[0]?.attempts), 5);
    assert.equal(await store.countTexts('call_g', 'code', null), 1);
  });

  test('a limit of three is three, however many clients claim at once', async () => {
    const claims = await Promise.all(Array.from({ length: 10 }, () => store.claimRates([{ key: 'num-code:cus_x', limit: 3, windowMs: 3_600_000 }], NOW)));
    assert.equal(claims.filter((claim) => claim.ok).length, 3);
    assert.equal(await store.countRates('num-code:cus_x', 3_600_000, NOW), 3);
  });

  test('a claim over two keys is all or nothing, and two claims over the same keys in opposite orders do not deadlock', async () => {
    const both = (first: string, second: string) =>
      store.claimRates(
        [
          { key: first, limit: 2, windowMs: null },
          { key: second, limit: 2, windowMs: null },
        ],
        NOW,
      );
    const claims = await Promise.all([both('k-a', 'k-b'), both('k-b', 'k-a'), both('k-a', 'k-b'), both('k-b', 'k-a')]);
    assert.equal(claims.filter((claim) => claim.ok).length, 2);
    assert.equal(await store.countRates('k-a', 1_000, NOW), 2);
    assert.equal(await store.countRates('k-b', 1_000, NOW), 2, 'a refused claim leaves nothing behind on either key');
  });

  test('released places are free again', async () => {
    const claim = await store.claimRates([{ key: 'call-link:x', limit: 1, windowMs: null }], NOW);
    assert.equal(claim.ok, true);
    assert.equal((await store.claimRates([{ key: 'call-link:x', limit: 1, windowMs: null }], NOW)).ok, false);
    if (claim.ok) await store.releaseRates(claim.ids);
    assert.equal((await store.claimRates([{ key: 'call-link:x', limit: 1, windowMs: null }], NOW)).ok, true);
  });

  test('a delivery status that arrives out of order never moves a text back, whichever client is first', async () => {
    await startCalls('call_h');
    await store.beginText({ callId: 'call_h', kind: 'link', linkKind: 'bill', toMasked: '+1415***0111', template: 'account_link', idempotencyKey: 'mcm-call_h-link-bill-1' }, NOW);
    await store.finishText('mcm-call_h-link-bill-1', { status: 'accepted', messageId: 'msg_h' });
    await Promise.all([store.recordTextStatus('msg_h', 'delivered', 0.01, null), store.recordTextStatus('msg_h', 'sent', null, null), store.recordTextStatus('msg_h', 'queued', null, null)]);
    const text = (await store.getCall('call_h'))?.texts[0];
    assert.equal(text?.status, 'delivered');
    assert.equal(text?.price, 0.01);
    assert.equal(await store.recordTextStatus('msg_unknown', 'delivered', null, null), false);
  });
});

describe('calls and customers under concurrent clients', () => {
  test('many calls started together each get a place in the list, newest first, and a repeated start changes nothing', async () => {
    const ids = Array.from({ length: 15 }, (_, index) => `call_${String(index).padStart(2, '0')}`);
    await Promise.all(ids.map((id) => store.startCall({ id, sessionId: `s_${id}`, callerMasked: null }, NOW)));
    await store.startCall({ id: 'call_00', sessionId: 'another', callerMasked: 'x' }, NOW + 1000);
    const listed = await store.listCalls({ limit: 50 });
    assert.equal(listed.length, 15);
    const seqs = await rawRows<{ seq: number }>(store, 'SELECT seq FROM calls ORDER BY seq');
    assert.deepEqual(seqs.map((row) => Number(row.seq)), Array.from({ length: 15 }, (_, index) => index + 1), 'every call has its own place');
    assert.equal((await store.getCall('call_00'))?.sessionId, 's_call_00', 'the repeated start did not replace the call');
  });

  test('replaceCustomers moves a phone number to another account, retires the rest and survives two clients at once', async () => {
    const moved = { ...TOM, phone: ELENA.phone };
    const gone = { ...ELENA, phone: '+14155550177' };
    await store.replaceCustomers([moved, gone]);
    assert.equal((await store.findCustomerByPhone(ELENA.phone))?.id, TOM.id);
    assert.equal((await store.findCustomerByPhone('+14155550177'))?.id, ELENA.id);
    assert.equal(await store.getCustomer(DANA.id), null, 'a customer left out is not found');
    assert.deepEqual((await store.listCustomers()).map((customer) => customer.id).sort(), [ELENA.id, TOM.id].sort());

    await Promise.all([store.replaceCustomers([ELENA, TOM]), store.replaceCustomers([TOM, DANA]), store.replaceCustomers([DANA, ELENA, TOM])]);
    const active = await store.listCustomers();
    assert.ok(active.length >= 2);
    assert.equal(new Set(active.map((customer) => customer.phone)).size, active.length);
  });

  test('replaceCustomers with an empty list retires everyone, and a customer comes back when listed again', async () => {
    await store.replaceCustomers([]);
    assert.deepEqual(await store.listCustomers(), []);
    assert.equal(await store.findCustomerByAccount(ELENA.accountNumber), null);
    await store.replaceCustomers([ELENA]);
    assert.equal((await store.findCustomerByAccount(ELENA.accountNumber))?.id, ELENA.id);
  });
});

describe('events keep the order they were written in', () => {
  test('a timeline comes back in write order with the digits redacted', async () => {
    await startCalls('call_i');
    for (const kind of ['a', 'b', 'c', 'd']) await store.addEvent('call_i', kind, { note: `code 123456 ${kind}` }, NOW);
    const events = (await store.getCall('call_i'))?.events ?? [];
    assert.deepEqual(events.map((event) => event.kind), ['a', 'b', 'c', 'd']);
    assert.ok(events.every((event) => !JSON.stringify(event.detail).includes('123456')));
  });
});

describe('a database made by an older version is upgraded in place', () => {
  const OLD_SQLITE = `
    CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL, account_number TEXT NOT NULL UNIQUE, phone TEXT NOT NULL UNIQUE, plan TEXT NOT NULL, outage_area TEXT NOT NULL, outage_active INTEGER NOT NULL, balance_due_cents INTEGER NOT NULL);
    CREATE TABLE calls (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, caller_masked TEXT, customer_id TEXT REFERENCES customers(id), started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, state TEXT NOT NULL DEFAULT 'greeting', transferred INTEGER NOT NULL DEFAULT 0, flagged_reason TEXT);
    CREATE TABLE codes (id TEXT PRIMARY KEY, call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE, customer_id TEXT NOT NULL REFERENCES customers(id), hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, created_at INTEGER NOT NULL);
  `;
  const OLD_POSTGRES = OLD_SQLITE;
  const ROWS = [
    "INSERT INTO customers VALUES ('cus_old', 'Old Timer', '40000001', '+14155550180', 'Fiber 500', 'Hill', 0, 1200)",
    "INSERT INTO calls (id, session_id, started_at) VALUES ('call_old_1', 's1', 1000), ('call_old_2', 's2', 1000), ('call_old_3', 's3', 2000)",
    "INSERT INTO codes VALUES ('cod_old_1', 'call_old_1', 'cus_old', 'h', 9999, 0, 'superseded', 1000), ('cod_old_2', 'call_old_1', 'cus_old', 'h', 9999, 0, 'active', 1000)",
  ];

  const checkUpgraded = async (upgraded: Store) => {
    assert.equal((await upgraded.getCustomer('cus_old'))?.name, 'Old Timer', 'the old customer is active');
    assert.deepEqual((await upgraded.listCalls()).map((call) => call.id), ['call_old_3', 'call_old_2', 'call_old_1'], 'old calls are ordered by their start, then by the order they were made in');
    assert.equal((await upgraded.latestCode('call_old_1'))?.id, 'cod_old_2');
    assert.equal(await upgraded.voidCode('cod_old_2'), true);
    assert.equal((await upgraded.latestCode('call_old_1'))?.id, 'cod_old_1', 'the old superseded code comes back');
    await upgraded.startCall({ id: 'call_new', sessionId: 's', callerMasked: null }, 3000);
    assert.equal((await upgraded.listCalls())[0]?.id, 'call_new');
    assert.equal(await upgraded.issueCode({ callId: 'call_new', customerId: 'cus_old', hash: 'h', expiresAt: 5000 }, 3000).then(Boolean), true);
  };

  test('SQLite: a file with the first tables gets the new columns, keeps its rows, and opens again without trouble', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcm-upgrade-'));
    scratch.push(dir);
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(OLD_SQLITE);
    for (const row of ROWS) old.exec(row);
    old.close();
    const first = new SqliteStore(path);
    await checkUpgraded(first);
    await first.close();
    const second = new SqliteStore(path);
    assert.equal((await second.listCalls()).length, 4, 'a second open does not add the columns again or lose rows');
    await second.close();
  });

  test('Postgres: tables without the new columns get them, keep their rows, and a second connect is harmless', { skip: POSTGRES_URL === '' }, async () => {
    const client = new pg.Client({ connectionString: POSTGRES_URL });
    await client.connect();
    try {
      await client.query('DROP TABLE IF EXISTS call_events, codes, texts, rate_events, webhook_events, calls, customers CASCADE');
      await client.query(OLD_POSTGRES);
      for (const row of ROWS) await client.query(row);
    } finally {
      await client.end();
    }
    const first = await PostgresStore.connect({ url: POSTGRES_URL, max: 2 });
    try {
      await checkUpgraded(first);
    } finally {
      await first.close();
    }
    const second = await PostgresStore.connect({ url: POSTGRES_URL, max: 2 });
    try {
      assert.equal((await second.listCalls()).length, 4);
    } finally {
      await second.close();
      // The old shape stays behind otherwise, and the suites that follow expect the current one.
      const client = new pg.Client({ connectionString: POSTGRES_URL });
      await client.connect();
      try {
        await client.query('DROP TABLE IF EXISTS call_events, codes, texts, rate_events, webhook_events, calls, customers CASCADE');
      } finally {
        await client.end();
      }
    }
  });
});
