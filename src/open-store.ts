import { PostgresStore } from './postgres-store';
import type { Store } from './store';

export interface StoreConfig {
  /** A postgres:// address. When set, the store lives in Postgres. */
  databaseUrl: string | null;
  /** The SQLite file, used when there is no `databaseUrl`. `:memory:` keeps it in memory. */
  databasePath: string;
  /** The most Postgres connections this process holds. */
  databasePoolMax?: number;
}

/** Opens the store the configuration names and creates or upgrades its schema. A path string opens SQLite at that path. */
export async function openStore(source: StoreConfig | string): Promise<Store> {
  if (typeof source === 'string') return openSqlite(source);
  if (source.databaseUrl) {
    try {
      return await PostgresStore.connect({ url: source.databaseUrl, ...(source.databasePoolMax !== undefined && { max: source.databasePoolMax }) });
    } catch (error) {
      // The message of a failed connection can hold the address, which holds the password.
      throw new Error(`Could not open the database named by DATABASE_URL (${error instanceof Error && 'code' in error ? String(error.code) : error instanceof Error ? error.name : 'unknown error'}).`);
    }
  }
  return openSqlite(source.databasePath);
}

/**
 * SQLite is loaded when it is needed. A host that runs on Postgres alone, such as a Vercel Function, never loads the native
 * module.
 */
async function openSqlite(path: string): Promise<Store> {
  const { SqliteStore } = await import('./sqlite-store');
  return new SqliteStore(path);
}
