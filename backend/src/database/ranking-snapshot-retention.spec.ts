import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRankingSnapshotRetention } from './ranking-snapshot-retention';

function fakeDataSource(databaseName: string, deleteCount = 0) {
  const statements: string[] = [];
  let released = false;
  const runner = {
    connect: async () => undefined,
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes('SELECT current_database()')) return [{ database_name: databaseName }];
      if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }];
      if (sql.includes('information_schema.columns')) return [{ ready: true }];
      if (sql.includes('DELETE FROM "jeho_own"."ranking_snapshots"')) {
        return Array.from({ length: deleteCount }, () => ({ deleted: 1 }));
      }
      return [];
    },
    release: async () => { released = true; },
  };
  return { statements, isReleased: () => released, dataSource: { createQueryRunner: () => runner } as any };
}

function restoreEnv(previous: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('ranking snapshot retention is disabled unless both safety flags are enabled', async () => {
  const previous = {
    JEHO_DB_CLEANUP_ENABLED: process.env.JEHO_DB_CLEANUP_ENABLED,
    JEHO_DB_CLEANUP_BACKUP_VERIFIED: process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED,
  };
  delete process.env.JEHO_DB_CLEANUP_ENABLED;
  delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  let connected = false;
  try {
    assert.equal(await runRankingSnapshotRetention({
      createQueryRunner: () => { connected = true; throw new Error('must not connect'); },
    } as any), 0);
    assert.equal(connected, false);
  } finally {
    restoreEnv(previous);
  }
});

test('ranking snapshot retention never deletes from a database outside the exact allowlist', async () => {
  const previous = {
    JEHO_DB_CLEANUP_ENABLED: process.env.JEHO_DB_CLEANUP_ENABLED,
    JEHO_DB_CLEANUP_BACKUP_VERIFIED: process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED,
    JEHO_DB_CLEANUP_ALLOWED_DATABASES: process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES,
  };
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  const fake = fakeDataSource('jeho-prod', 2);
  try {
    assert.equal(await runRankingSnapshotRetention(fake.dataSource), 0);
    assert.equal(fake.statements.some((sql) => sql.includes('DELETE FROM "jeho_own"."ranking_snapshots"')), false);
    assert.equal(fake.isReleased(), true);
  } finally {
    restoreEnv(previous);
  }
});

test('scheduled ranking retention deletes only expired cache snapshots in one bounded batch on verified staging', async () => {
  const previous = {
    JEHO_DB_CLEANUP_ENABLED: process.env.JEHO_DB_CLEANUP_ENABLED,
    JEHO_DB_CLEANUP_BACKUP_VERIFIED: process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED,
    JEHO_DB_CLEANUP_ALLOWED_DATABASES: process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES,
  };
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  const fake = fakeDataSource('jeho-staging', 3);
  try {
    assert.equal(await runRankingSnapshotRetention(fake.dataSource), 3);
    const sql = fake.statements.find((statement) => statement.includes('DELETE FROM "jeho_own"."ranking_snapshots"'));
    assert.ok(sql);
    assert.match(sql, /'daily'.*14 days/s);
    assert.match(sql, /'weekly'.*90 days/s);
    assert.match(sql, /'monthly'.*400 days/s);
    assert.match(sql, /LIMIT 2000/);
    assert.match(sql, /FOR UPDATE SKIP LOCKED/);
    assert.equal(fake.statements.some((statement) => statement.includes('VACUUM (ANALYZE) "jeho_own"."ranking_snapshots"')), true);
    assert.equal(fake.statements.some((statement) => statement.includes('pg_advisory_unlock')), true);
    assert.equal(fake.isReleased(), true);
  } finally {
    restoreEnv(previous);
  }
});
