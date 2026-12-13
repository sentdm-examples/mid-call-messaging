import { PostgresStore } from '../src/postgres-store';
import type { SqlStore } from '../src/sql-store';
import { SqliteStore } from '../src/sqlite-store';
import type { Store } from '../src/store';

/** The address of a throwaway Postgres database. When it is set, the suites run on Postgres instead of SQLite in memory. */
export const POSTGRES_URL = process.env.TEST_DATABASE_URL ?? '';

const TABLES = 'customers, calls, call_events, codes, texts, rate_events, webhook_events';

let shared: Promise<PostgresStore> | null = null;

/**
 * SQLite in memory, or Postgres with every table emptied when TEST_DATABASE_URL is set. A test file opens one Postgres
 * pool and every test of the file shares it, so hundreds of tests do not use up the connections of the server. Its
 * `close` does nothing for that reason: the pool ends with the process.
 */
export async function openTestStore(): Promise<Store> {
  if (!POSTGRES_URL) return new SqliteStore(':memory:');
  shared ??= PostgresStore.connect({ url: POSTGRES_URL, max: 5 });
  const store = await shared;
  // A write that the previous test left in flight can hold a lock that the truncate needs. Postgres breaks that deadlock by cancelling one side, so the truncate tries again.
  for (let attempt = 1; ; attempt++) {
    try {
      await store.backend.run(`TRUNCATE ${TABLES} RESTART IDENTITY CASCADE`);
      break;
    } catch (error) {
      if (attempt >= 5 || !(error instanceof Error && 'code' in error && error.code === '40P01')) throw error;
    }
  }
  return Object.create(store, { close: { value: async () => undefined } }) as Store;
}

/**
 * A second store on the same data, as after a restart. SQLite takes the path of a file that the first store used, and
 * Postgres reopens the same database without emptying it.
 */
export async function reopenTestStore(path: string): Promise<Store> {
  if (!POSTGRES_URL) return new SqliteStore(path);
  shared ??= PostgresStore.connect({ url: POSTGRES_URL, max: 5 });
  return Object.create(await shared, { close: { value: async () => undefined } }) as Store;
}

/** Reads rows the Store interface does not expose. Placeholders are `?` on both databases. */
export function rawRows<T = Record<string, unknown>>(store: Store, sql: string, params: unknown[] = []): Promise<T[]> {
  return (store as SqlStore).backend.query<T>(sql, params);
}

/** Runs a statement the Store interface does not offer, for example to age a row. */
export function rawRun(store: Store, sql: string, params: unknown[] = []): Promise<number> {
  return (store as SqlStore).backend.run(sql, params);
}
