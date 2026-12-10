import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { openStore } from '../src/open-store';
import { PostgresStore, postgresSsl } from '../src/postgres-store';
import { SqliteStore } from '../src/sqlite-store';
import type { SqlStore } from '../src/sql-store';
import { POSTGRES_URL } from './store-open';

describe('which database openStore opens', () => {
  test('SQLite at the path when there is no DATABASE_URL, and a path string opens SQLite too', async () => {
    const byConfig = await openStore({ databaseUrl: null, databasePath: ':memory:' });
    const byPath = await openStore(':memory:');
    assert.ok(byConfig instanceof SqliteStore);
    assert.ok(byPath instanceof SqliteStore);
    await byConfig.close();
    await byPath.close();
  });

  test('an unreachable Postgres is an error that names DATABASE_URL and never shows the address or its password', async () => {
    await assert.rejects(
      openStore({ databaseUrl: 'postgresql://user:hunter2secret@127.0.0.1:1/nodb', databasePath: ':memory:' }),
      (error: Error) => /DATABASE_URL/.test(error.message) && !/hunter2secret|127\.0\.0\.1/.test(error.message),
    );
  });
});

describe('postgresSsl', () => {
  test('a loopback host speaks plain text and any other host gets TLS, unless the address says otherwise', () => {
    assert.equal(postgresSsl('postgresql://localhost/db'), false);
    assert.equal(postgresSsl('postgresql://u:p@127.0.0.1:5432/db'), false);
    assert.equal(postgresSsl('postgresql://u:p@[::1]/db'), false);
    assert.equal(postgresSsl('postgres://u:p@db.example.com/db'), true);
    assert.equal(postgresSsl('postgres://u:p@db.example.com/db?sslmode=disable'), false);
    assert.equal(postgresSsl('postgres://u:p@db.example.com/db?sslmode=require'), undefined, 'the address decides');
    assert.equal(postgresSsl('postgres://u:p@localhost/db?sslmode=require'), undefined);
  });
});

describe('the Postgres pool', { skip: POSTGRES_URL === '' }, () => {
  const poolOf = (store: PostgresStore) => (store as SqlStore & { backend: { pool: pg.Pool } }).backend.pool;

  test('is small, gives up idle connections, fails fast and lets a serverless process exit', async () => {
    const store = await PostgresStore.connect({ url: POSTGRES_URL });
    try {
      const options = poolOf(store).options;
      assert.equal(options.max, 3);
      assert.equal(options.idleTimeoutMillis, 10_000);
      assert.equal(options.connectionTimeoutMillis, 5_000);
      assert.equal(options.allowExitOnIdle, true);
    } finally {
      await store.close();
    }
  });

  test('takes its size from DATABASE_POOL_MAX', async () => {
    const store = await PostgresStore.connect({ url: POSTGRES_URL, max: 7 });
    try {
      assert.equal(poolOf(store).options.max, 7);
    } finally {
      await store.close();
    }
  });
});
