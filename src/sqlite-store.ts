import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { type Backend, COLUMN_UPGRADES, type Db, schemaStatements, SqlStore, type Tx } from './sql-store';

class SqliteBackend implements Backend {
  private readonly db: Database.Database;
  // One connection serves every call. A transaction spans awaits, so other calls wait until it ends.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('synchronous = NORMAL');
    for (const statement of schemaStatements('sqlite')) this.db.exec(statement);
    this.addMissingColumns();
  }

  // CREATE TABLE IF NOT EXISTS keeps an older table as it is, so a column added later is added here and filled for the old rows.
  private addMissingColumns(): void {
    for (const { table, name, definition, backfill } of COLUMN_UPGRADES) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (columns.some((column) => column.name === name)) continue;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition.sqlite}`);
      this.db.exec(backfill.sqlite);
    }
  }

  private exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private direct(): Db {
    return {
      query: async <T>(sql: string, params: unknown[] = []) => this.db.prepare(sql).all(...params) as T[],
      run: async (sql, params = []) => this.db.prepare(sql).run(...params).changes,
    };
  }

  query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.exclusive(() => this.direct().query<T>(sql, params));
  }

  run(sql: string, params: unknown[] = []): Promise<number> {
    return this.exclusive(() => this.direct().run(sql, params));
  }

  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await work({ ...this.direct(), lock: async () => undefined });
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    await this.exclusive(() => {
      this.db.close();
    });
  }
}

/** The store on a SQLite file, or in memory with the path `:memory:`. */
export class SqliteStore extends SqlStore {
  constructor(path: string) {
    super(new SqliteBackend(path));
  }
}
