import pg from 'pg';
import { type Backend, COLUMN_UPGRADES, type Db, schemaStatements, SqlStore, type Tx } from './sql-store';

// Any constant works: it only has to be the same in every process that creates the schema.
const SCHEMA_LOCK = 7_204_113;

export interface PostgresOptions {
  url: string;
  /** The most connections this process holds. Default 3, which suits serverless functions. */
  max?: number;
}

/** Turns `?` placeholders into `$1`, `$2` and so on. No statement of the store has a `?` inside a string. */
const numbered = (sql: string): string => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

const over = (target: pg.Pool | pg.PoolClient): Db => ({
  query: async <T>(sql: string, params: unknown[] = []) => (await target.query(numbered(sql), params)).rows as T[],
  run: async (sql, params = []) => (await target.query(numbered(sql), params)).rowCount ?? 0,
});

const BIGINT_OID = 20;

/** BIGINT comes back as text by default. Every value this store keeps in one is far below 2^53, so it becomes a number. */
const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === BIGINT_OID ? (value: string) => Number(value) : pg.types.getTypeParser(oid, format as 'text'))) as typeof pg.types.getTypeParser,
};

/** Loopback addresses speak plain text. Any other host gets TLS unless the address says `sslmode=disable`. */
export function postgresSsl(url: string): pg.PoolConfig['ssl'] {
  const parsed = new URL(url);
  const mode = parsed.searchParams.get('sslmode');
  if (mode === 'disable') return false;
  if (mode) return undefined;
  const host = parsed.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '';
  return !loopback;
}

class PostgresBackend implements Backend {
  private readonly pooled: Db;

  constructor(readonly pool: pg.Pool) {
    this.pooled = over(pool);
  }

  query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.pooled.query<T>(sql, params);
  }

  run(sql: string, params?: unknown[]): Promise<number> {
    return this.pooled.run(sql, params);
  }

  async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work({ ...over(client), lock: async (key) => void (await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])) });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Creates what is missing. An advisory lock keeps two processes that start together from creating the schema at once. */
  async createSchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
      try {
        for (const statement of schemaStatements('postgres')) await client.query(statement);
        for (const { table, name, definition, backfill } of COLUMN_UPGRADES) {
          const present = await client.query('SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2', [table, name]);
          if (present.rowCount) continue;
          await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${name} ${definition.postgres}`);
          await client.query(backfill.postgres);
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]);
      }
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

/** The store on Postgres. */
export class PostgresStore extends SqlStore {
  static async connect(options: PostgresOptions): Promise<PostgresStore> {
    const pool = new pg.Pool({
      connectionString: options.url,
      ssl: postgresSsl(options.url),
      max: options.max ?? 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      // A serverless function that has nothing left to do must be able to exit with its pool open.
      allowExitOnIdle: true,
      types,
    });
    pool.on('error', () => undefined);
    const backend = new PostgresBackend(pool);
    try {
      await backend.createSchema();
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
    return new PostgresStore(backend);
  }
}
