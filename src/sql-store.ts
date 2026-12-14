import { randomUUID } from 'node:crypto';
import {
  type BeginText,
  type CallDetail,
  type CallEvent,
  type CallRow,
  type CallState,
  type CodeRow,
  type CodeStatus,
  type CustomerRecord,
  FINAL_TEXT_STATUSES,
  type PendingText,
  type RateClaim,
  type RateRequest,
  redactDigits,
  type Store,
  type Summary,
  type TextKind,
  type TextRow,
} from './store';

// One implementation of the Store interface for both databases. The SQL is the common subset of SQLite and Postgres,
// written with `?` placeholders. Each backend supplies only the connection, the transaction handling and the schema,
// so the two cannot drift apart.

export interface Db {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Returns the number of rows changed. */
  run(sql: string, params?: unknown[]): Promise<number>;
}

export interface Tx extends Db {
  /** Serializes transactions that name the same key until this one ends. SQLite runs transactions one at a time already. */
  lock(key: string): Promise<void>;
}

export interface Backend extends Db {
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type Dialect = 'sqlite' | 'postgres';

const DAY_MS = 86_400_000;

/** A column added after the first release. CREATE TABLE IF NOT EXISTS keeps an older table as it is, so each backend adds the column to an existing table. */
export interface ColumnUpgrade {
  table: string;
  name: string;
  /** Type and default, for each dialect. */
  definition: Record<Dialect, string>;
  /** Fills the column for rows that existed before it. */
  backfill: Record<Dialect, string>;
}

export const COLUMN_UPGRADES: readonly ColumnUpgrade[] = [
  {
    table: 'customers',
    name: 'active',
    definition: { sqlite: 'INTEGER NOT NULL DEFAULT 1', postgres: 'INTEGER NOT NULL DEFAULT 1' },
    backfill: { sqlite: 'SELECT 1', postgres: 'SELECT 1' },
  },
  {
    table: 'calls',
    name: 'seq',
    definition: { sqlite: 'INTEGER NOT NULL DEFAULT 0', postgres: 'BIGINT NOT NULL DEFAULT 0' },
    backfill: {
      sqlite: 'UPDATE calls SET seq = rowid WHERE seq = 0',
      postgres: 'UPDATE calls SET seq = sub.r FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY started_at, id) AS r FROM calls) sub WHERE calls.id = sub.id AND calls.seq = 0',
    },
  },
  {
    table: 'codes',
    name: 'n',
    definition: { sqlite: 'INTEGER NOT NULL DEFAULT 0', postgres: 'BIGINT NOT NULL DEFAULT 0' },
    backfill: {
      sqlite: 'UPDATE codes SET n = rowid WHERE n = 0',
      postgres: 'UPDATE codes SET n = sub.r FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY call_id ORDER BY created_at, id) AS r FROM codes) sub WHERE codes.id = sub.id AND codes.n = 0',
    },
  },
];

/** The statements that create the tables and indexes. They are safe to run again. */
export function schemaStatements(dialect: Dialect): string[] {
  const pg = dialect === 'postgres';
  // Milliseconds since the epoch do not fit in a Postgres INTEGER.
  const big = pg ? 'BIGINT' : 'INTEGER';
  const serial = pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return [
    `CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      account_number TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL,
      outage_area TEXT NOT NULL,
      outage_active INTEGER NOT NULL,
      balance_due_cents INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      caller_masked TEXT,
      customer_id TEXT REFERENCES customers (id),
      started_at ${big} NOT NULL,
      ended_at ${big},
      end_reason TEXT,
      state TEXT NOT NULL DEFAULT 'greeting',
      transferred INTEGER NOT NULL DEFAULT 0,
      flagged_reason TEXT,
      seq ${big} NOT NULL DEFAULT 0
    )`,
    'CREATE INDEX IF NOT EXISTS calls_started ON calls (started_at)',
    `CREATE TABLE IF NOT EXISTS call_events (
      id ${serial},
      call_id TEXT NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      "at" ${big} NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS call_events_call ON call_events (call_id, id)',
    `CREATE TABLE IF NOT EXISTS codes (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES customers (id),
      hash TEXT NOT NULL,
      expires_at ${big} NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at ${big} NOT NULL,
      n ${big} NOT NULL DEFAULT 0
    )`,
    "CREATE UNIQUE INDEX IF NOT EXISTS codes_one_active_per_call ON codes (call_id) WHERE status = 'active'",
    `CREATE TABLE IF NOT EXISTS texts (
      id ${serial},
      call_id TEXT NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      link_kind TEXT,
      to_masked TEXT NOT NULL,
      template TEXT NOT NULL,
      message_id TEXT,
      status TEXT NOT NULL,
      price DOUBLE PRECISION,
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at ${big} NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS texts_message ON texts (message_id)',
    'CREATE INDEX IF NOT EXISTS texts_call ON texts (call_id, id)',
    `CREATE TABLE IF NOT EXISTS rate_events (
      id ${serial},
      key TEXT NOT NULL,
      "at" ${big} NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS rate_events_key ON rate_events (key, "at")',
    `CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      seen_at ${big} NOT NULL
    )`,
  ];
}


interface CustomerSql {
  id: string;
  name: string;
  account_number: string;
  phone: string;
  plan: string;
  outage_area: string;
  outage_active: number;
  balance_due_cents: number;
}

interface CodeSql {
  id: string;
  call_id: string;
  customer_id: string;
  hash: string;
  expires_at: number;
  attempts: number;
  status: CodeStatus;
  created_at: number;
}

interface CallSql {
  id: string;
  session_id: string;
  caller_masked: string | null;
  customer_id: string | null;
  customer_name: string | null;
  started_at: number;
  ended_at: number | null;
  end_reason: string | null;
  state: CallState;
  transferred: number;
  flagged_reason: string | null;
}

interface EventSql {
  id: number;
  kind: string;
  detail: string;
  at: number;
}

interface TextSql {
  id: number;
  call_id: string;
  kind: TextKind;
  link_kind: string | null;
  to_masked: string;
  template: string;
  message_id: string | null;
  status: string;
  price: number | null;
  reason: string | null;
  attempts: number;
  idempotency_key: string;
  created_at: number;
}

const customerOf = (row: CustomerSql): CustomerRecord => ({
  id: row.id,
  name: row.name,
  accountNumber: row.account_number,
  phone: row.phone,
  plan: row.plan,
  outageArea: row.outage_area,
  outageActive: Number(row.outage_active) === 1,
  balanceDueCents: Number(row.balance_due_cents),
});

const codeOf = (row: CodeSql): CodeRow => ({
  id: row.id,
  callId: row.call_id,
  customerId: row.customer_id,
  hash: row.hash,
  expiresAt: Number(row.expires_at),
  attempts: Number(row.attempts),
  status: row.status,
  createdAt: Number(row.created_at),
});

const iso = (ms: number) => new Date(Number(ms)).toISOString();

const callOf = (row: CallSql): CallRow => ({
  id: row.id,
  sessionId: row.session_id,
  callerMasked: row.caller_masked,
  customerId: row.customer_id,
  customerName: row.customer_name,
  startedAt: iso(row.started_at),
  endedAt: row.ended_at === null ? null : iso(row.ended_at),
  endReason: row.end_reason,
  state: row.state,
  transferred: Number(row.transferred) === 1,
  flaggedReason: row.flagged_reason,
});

const textOf = (row: TextSql): TextRow => ({
  id: Number(row.id),
  callId: row.call_id,
  kind: row.kind,
  linkKind: row.link_kind,
  toMasked: row.to_masked,
  template: row.template,
  messageId: row.message_id,
  status: row.status,
  price: row.price === null ? null : Number(row.price),
  reason: row.reason,
  attempts: Number(row.attempts),
  idempotencyKey: row.idempotency_key,
  createdAt: iso(row.created_at),
});

const redact = (value: unknown): unknown => {
  if (typeof value === 'string') return redactDigits(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redact(inner)]));
  return value;
};

/** Where a Sent status sits in a text's life. A status never moves to a lower rank. */
const STATUS_RANK: Record<string, number> = {
  pending: 0,
  accepted: 1,
  queued: 1,
  unconfirmed: 1,
  sent: 2,
  delivered: 3,
  read: 3,
  failed: 3,
  undelivered: 3,
  rejected: 3,
  blocked: 3,
  cancelled: 3,
};
const rankOf = (status: string) => STATUS_RANK[status.toLowerCase()] ?? 2;

const CALL_SELECT = `SELECT c.id, c.session_id, c.caller_masked, c.customer_id, u.name AS customer_name, c.started_at, c.ended_at, c.end_reason, c.state, c.transferred, c.flagged_reason
  FROM calls c LEFT JOIN customers u ON u.id = c.customer_id`;

const first = async <T>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> => (await db.query<T>(sql, params))[0];
const count = async (db: Db, sql: string, params: unknown[] = []): Promise<number> => Number((await first<{ n: number }>(db, sql, params))?.n ?? 0);

const UPSERT_CUSTOMER = `INSERT INTO customers (id, name, account_number, phone, plan, outage_area, outage_active, balance_due_cents, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT (id) DO UPDATE SET name = excluded.name, account_number = excluded.account_number, phone = excluded.phone, plan = excluded.plan,
    outage_area = excluded.outage_area, outage_active = excluded.outage_active, balance_due_cents = excluded.balance_due_cents, active = 1`;

const customerParams = (customer: CustomerRecord): unknown[] => [
  customer.id,
  customer.name,
  customer.accountNumber,
  customer.phone,
  customer.plan,
  customer.outageArea,
  customer.outageActive ? 1 : 0,
  customer.balanceDueCents,
];

export class SqlStore implements Store {
  constructor(readonly backend: Backend) {}

  async upsertCustomer(customer: CustomerRecord): Promise<void> {
    await this.backend.run(UPSERT_CUSTOMER, customerParams(customer));
  }

  // Inactive rows give up their phone and account number, which are unique, so a number can move to another account.
  async replaceCustomers(customers: CustomerRecord[]): Promise<void> {
    await this.backend.transaction(async (tx) => {
      await tx.lock('customers');
      const ids = customers.map((customer) => customer.id);
      if (ids.length === 0) {
        await tx.run("UPDATE customers SET active = 0, phone = 'inactive:' || id, account_number = 'inactive:' || id");
        return;
      }
      const marks = ids.map(() => '?').join(', ');
      await tx.run(`UPDATE customers SET active = 0, phone = 'inactive:' || id, account_number = 'inactive:' || id WHERE id NOT IN (${marks})`, ids);
      await tx.run(`UPDATE customers SET phone = 'moving:' || id, account_number = 'moving:' || id WHERE id IN (${marks})`, ids);
      for (const customer of customers) await tx.run(UPSERT_CUSTOMER, customerParams(customer));
    });
  }

  async getCustomer(id: string): Promise<CustomerRecord | null> {
    const row = await first<CustomerSql>(this.backend, 'SELECT * FROM customers WHERE id = ? AND active = 1', [id]);
    return row ? customerOf(row) : null;
  }

  async findCustomerByPhone(phone: string): Promise<CustomerRecord | null> {
    const row = await first<CustomerSql>(this.backend, 'SELECT * FROM customers WHERE phone = ? AND active = 1', [phone]);
    return row ? customerOf(row) : null;
  }

  async findCustomerByAccount(accountNumber: string): Promise<CustomerRecord | null> {
    const row = await first<CustomerSql>(this.backend, 'SELECT * FROM customers WHERE account_number = ? AND active = 1', [accountNumber]);
    return row ? customerOf(row) : null;
  }

  async listCustomers(): Promise<CustomerRecord[]> {
    return (await this.backend.query<CustomerSql>('SELECT * FROM customers WHERE active = 1 ORDER BY name')).map(customerOf);
  }

  async startCall(input: { id: string; sessionId: string; callerMasked: string | null }, now: number): Promise<void> {
    await this.backend.transaction(async (tx) => {
      await tx.lock('calls');
      await tx.run(
        "INSERT INTO calls (id, session_id, caller_masked, started_at, state, seq) VALUES (?, ?, ?, ?, 'greeting', (SELECT COALESCE(MAX(seq), 0) + 1 FROM calls)) ON CONFLICT (id) DO NOTHING",
        [input.id, input.sessionId, input.callerMasked, now],
      );
    });
  }

  async setCallCustomer(callId: string, customerId: string): Promise<void> {
    await this.backend.run('UPDATE calls SET customer_id = ? WHERE id = ?', [customerId, callId]);
  }

  async setCallState(callId: string, state: CallState): Promise<void> {
    await this.backend.run('UPDATE calls SET state = ? WHERE id = ?', [state, callId]);
  }

  async flagCall(callId: string, reason: string): Promise<void> {
    await this.backend.run('UPDATE calls SET flagged_reason = ? WHERE id = ?', [reason.slice(0, 200), callId]);
  }

  async markTransferred(callId: string): Promise<void> {
    await this.backend.run('UPDATE calls SET transferred = 1 WHERE id = ?', [callId]);
  }

  async endCall(callId: string, reason: string, now: number): Promise<void> {
    await this.backend.run('UPDATE calls SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL', [now, reason.slice(0, 80), callId]);
  }

  async addEvent(callId: string, kind: string, detail: Record<string, unknown>, now: number): Promise<void> {
    await this.backend.run('INSERT INTO call_events (call_id, kind, detail, "at") VALUES (?, ?, ?, ?)', [callId, kind, JSON.stringify(redact(detail)), now]);
  }

  async listCalls(options: { limit?: number; offset?: number } = {}): Promise<CallRow[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const offset = Math.max(options.offset ?? 0, 0);
    return (await this.backend.query<CallSql>(`${CALL_SELECT} ORDER BY c.started_at DESC, c.seq DESC, c.id DESC LIMIT ? OFFSET ?`, [limit, offset])).map(callOf);
  }

  async getCall(id: string): Promise<CallDetail | null> {
    const row = await first<CallSql>(this.backend, `${CALL_SELECT} WHERE c.id = ?`, [id]);
    if (!row) return null;
    const events = (await this.backend.query<EventSql>('SELECT id, kind, detail, "at" AS "at" FROM call_events WHERE call_id = ? ORDER BY id', [id])).map(
      (event): CallEvent => ({ id: Number(event.id), kind: event.kind, detail: JSON.parse(event.detail) as Record<string, unknown>, at: iso(event.at) }),
    );
    const texts = (await this.backend.query<TextSql>('SELECT * FROM texts WHERE call_id = ? ORDER BY id', [id])).map(textOf);
    return { ...callOf(row), events, texts };
  }

  async summary(now: number): Promise<Summary> {
    const db = this.backend;
    const [calls, callsLast24h, activeCalls, transferred, flagged, codesSent, codesVerified, linksSent, textsDelivered, textsFailed] = await Promise.all([
      count(db, 'SELECT COUNT(*) AS n FROM calls'),
      count(db, 'SELECT COUNT(*) AS n FROM calls WHERE started_at > ?', [now - DAY_MS]),
      count(db, 'SELECT COUNT(*) AS n FROM calls WHERE ended_at IS NULL AND started_at > ?', [now - 2 * 3_600_000]),
      count(db, 'SELECT COUNT(*) AS n FROM calls WHERE transferred = 1'),
      count(db, 'SELECT COUNT(*) AS n FROM calls WHERE flagged_reason IS NOT NULL'),
      count(db, "SELECT COUNT(*) AS n FROM codes WHERE status != 'void'"),
      count(db, "SELECT COUNT(*) AS n FROM codes WHERE status = 'used'"),
      count(db, "SELECT COUNT(*) AS n FROM texts WHERE kind = 'link' AND status NOT IN ('failed', 'pending')"),
      count(db, "SELECT COUNT(*) AS n FROM texts WHERE status IN ('delivered', 'read')"),
      count(db, "SELECT COUNT(*) AS n FROM texts WHERE status IN ('failed', 'undelivered', 'rejected')"),
    ]);
    return { calls, callsLast24h, activeCalls, transferred, flagged, codesSent, codesVerified, linksSent, textsDelivered, textsFailed };
  }

  async issueCode(input: { callId: string; customerId: string; hash: string; expiresAt: number }, now: number): Promise<string> {
    return this.backend.transaction(async (tx) => {
      await tx.lock(`code:${input.callId}`);
      await tx.run("UPDATE codes SET status = 'superseded' WHERE call_id = ? AND status = 'active'", [input.callId]);
      const id = `cod_${randomUUID()}`;
      await tx.run(
        "INSERT INTO codes (id, call_id, customer_id, hash, expires_at, attempts, status, created_at, n) VALUES (?, ?, ?, ?, ?, 0, 'active', ?, (SELECT COALESCE(MAX(n), 0) + 1 FROM codes WHERE call_id = ?))",
        [id, input.callId, input.customerId, input.hash, input.expiresAt, now, input.callId],
      );
      return id;
    });
  }

  async latestCode(callId: string): Promise<CodeRow | null> {
    const row = await first<CodeSql>(this.backend, "SELECT * FROM codes WHERE call_id = ? AND status != 'void' ORDER BY created_at DESC, n DESC, id DESC LIMIT 1", [callId]);
    return row ? codeOf(row) : null;
  }

  async bumpCodeAttempts(codeId: string): Promise<number | null> {
    const row = await first<{ attempts: number }>(this.backend, "UPDATE codes SET attempts = attempts + 1 WHERE id = ? AND status = 'active' RETURNING attempts", [codeId]);
    return row ? Number(row.attempts) : null;
  }

  async transitionCode(codeId: string, from: CodeStatus, to: CodeStatus): Promise<boolean> {
    return (await this.backend.run('UPDATE codes SET status = ? WHERE id = ? AND status = ?', [to, codeId, from])) === 1;
  }

  async hasUsedCode(callId: string, customerId: string): Promise<boolean> {
    return (await count(this.backend, "SELECT COUNT(*) AS n FROM codes WHERE call_id = ? AND customer_id = ? AND status = 'used'", [callId, customerId])) > 0;
  }

  async callAttempts(callId: string): Promise<number> {
    return count(this.backend, 'SELECT COALESCE(SUM(attempts), 0) AS n FROM codes WHERE call_id = ?', [callId]);
  }

  async voidCode(codeId: string): Promise<boolean> {
    const code = await first<{ call_id: string }>(this.backend, 'SELECT call_id FROM codes WHERE id = ?', [codeId]);
    if (!code) return false;
    return this.backend.transaction(async (tx) => {
      await tx.lock(`code:${code.call_id}`);
      const changed = (await tx.run("UPDATE codes SET status = 'void' WHERE id = ? AND status = 'active'", [codeId])) === 1;
      if (changed) {
        await tx.run("UPDATE codes SET status = 'active' WHERE id = (SELECT id FROM codes WHERE call_id = ? AND status = 'superseded' ORDER BY created_at DESC, n DESC, id DESC LIMIT 1)", [code.call_id]);
      }
      return changed;
    });
  }

  async claimRates(requests: RateRequest[], now: number): Promise<RateClaim> {
    return this.backend.transaction(async (tx) => {
      // Keys are locked in a fixed order, so two claims over the same keys cannot wait on each other.
      for (const key of [...new Set(requests.map((request) => request.key))].sort()) await tx.lock(`rate:${key}`);
      for (const request of requests) {
        const since = request.windowMs === null ? -1 : now - request.windowMs;
        if ((await count(tx, 'SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND "at" > ?', [request.key, since])) >= request.limit) return { ok: false, key: request.key };
      }
      const ids: number[] = [];
      for (const request of requests) {
        const row = await first<{ id: number }>(tx, 'INSERT INTO rate_events (key, "at") VALUES (?, ?) RETURNING id', [request.key, now]);
        ids.push(Number(row?.id));
      }
      return { ok: true, ids };
    });
  }

  async releaseRates(ids: number[]): Promise<void> {
    for (const id of ids) await this.backend.run('DELETE FROM rate_events WHERE id = ?', [id]);
  }

  async countRates(key: string, windowMs: number, now: number): Promise<number> {
    return count(this.backend, 'SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND "at" > ?', [key, now - windowMs]);
  }

  async beginText(input: BeginText, now: number): Promise<TextRow> {
    const row = await first<TextSql>(
      this.backend,
      `INSERT INTO texts (call_id, kind, link_kind, to_masked, template, status, attempts, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)
       ON CONFLICT (idempotency_key) DO UPDATE SET attempts = texts.attempts + 1
       RETURNING *`,
      [input.callId, input.kind, input.linkKind, input.toMasked, input.template, input.idempotencyKey, now],
    );
    if (!row) throw new Error('The text row was not saved.');
    return textOf(row);
  }

  async finishText(idempotencyKey: string, update: { status: string; messageId?: string | null; reason?: string | null }): Promise<void> {
    await this.backend.run('UPDATE texts SET status = ?, message_id = COALESCE(?, message_id), reason = ? WHERE idempotency_key = ?', [
      update.status,
      update.messageId ?? null,
      update.reason ? redactDigits(update.reason).slice(0, 200) : null,
      idempotencyKey,
    ]);
  }

  async pendingTexts(sinceMs: number, limit: number): Promise<PendingText[]> {
    const marks = FINAL_TEXT_STATUSES.map(() => '?').join(', ');
    const rows = await this.backend.query<{ message_id: string; status: string }>(
      `SELECT message_id, status FROM texts WHERE message_id IS NOT NULL AND created_at > ? AND lower(status) NOT IN (${marks}) ORDER BY created_at ASC, id ASC LIMIT ?`,
      [sinceMs, ...FINAL_TEXT_STATUSES, limit],
    );
    return rows.map((row) => ({ messageId: row.message_id, status: row.status }));
  }

  async countTexts(callId: string, kind: TextKind, linkKind: string | null): Promise<number> {
    return count(this.backend, "SELECT COUNT(*) AS n FROM texts WHERE call_id = ? AND kind = ? AND COALESCE(link_kind, '') = ?", [callId, kind, linkKind ?? '']);
  }

  async getText(id: number): Promise<TextRow | null> {
    const row = await first<TextSql>(this.backend, 'SELECT * FROM texts WHERE id = ?', [id]);
    return row ? textOf(row) : null;
  }

  async recordTextStatus(messageId: string, status: string, price: number | null, reason: string | null): Promise<boolean> {
    return this.backend.transaction(async (tx) => {
      await tx.lock(`text:${messageId}`);
      const row = await first<TextSql>(tx, 'SELECT * FROM texts WHERE message_id = ? ORDER BY id LIMIT 1', [messageId]);
      if (!row) return false;
      const next = rankOf(status);
      const current = rankOf(row.status);
      if (next > current || (next === current && status === row.status)) {
        await tx.run('UPDATE texts SET status = ?, price = COALESCE(?, price), reason = COALESCE(?, reason) WHERE id = ?', [status, price, reason ? redactDigits(reason).slice(0, 200) : null, row.id]);
      }
      return true;
    });
  }

  async claimWebhookEvent(id: string, now: number): Promise<boolean> {
    return (await this.backend.run('INSERT INTO webhook_events (id, seen_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING', [id, now])) === 1;
  }

  async releaseWebhookEvent(id: string): Promise<void> {
    await this.backend.run('DELETE FROM webhook_events WHERE id = ?', [id]);
  }

  async prune(now: number): Promise<void> {
    await this.backend.run('DELETE FROM rate_events WHERE "at" < ?', [now - DAY_MS]);
    await this.backend.run('DELETE FROM webhook_events WHERE seen_at < ?', [now - DAY_MS]);
  }

  close(): Promise<void> {
    return this.backend.close();
  }
}
