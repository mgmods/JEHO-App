import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyTaskStateRetention } from './daily-task-state-retention';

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
      if (sql.includes('DELETE FROM "jeho_own"."app_settings"')) {
        return Array.from({ length: deleteCount }, () => ({ deleted: 1 }));
      }
      return [];
    },
    release: async () => { released = true; },
  };
  return {
    statements,
    isReleased: () => released,
    dataSource: { createQueryRunner: () => runner } as any,
  };
}

test('daily task retention is disabled without both explicit staging cleanup flags', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  delete process.env.JEHO_DB_CLEANUP_ENABLED;
  delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  let runnerCreated = false;
  try {
    const deleted = await runDailyTaskStateRetention({
      createQueryRunner: () => { runnerCreated = true; throw new Error('must not connect'); },
    } as any);
    assert.equal(deleted, 0);
    assert.equal(runnerCreated, false);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
  }
});

test('daily task retention never deletes from production', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const previousAllowlist = process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  const fake = fakeDataSource('jeho-prod', 3);
  try {
    const deleted = await runDailyTaskStateRetention(fake.dataSource);
    assert.equal(deleted, 0);
    assert.equal(fake.statements.some((sql) => sql.includes('DELETE FROM "jeho_own"."app_settings"')), false);
    assert.equal(fake.isReleased(), true);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
    if (previousAllowlist === undefined) delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
    else process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = previousAllowlist;
  }
});

test('daily task retention permits production only when its exact database is allowlisted', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const previousAllowlist = process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = 'jeho-staging,jeho-prod';
  const fake = fakeDataSource('jeho-prod', 3);
  try {
    const deleted = await runDailyTaskStateRetention(fake.dataSource);
    assert.equal(deleted, 3);
    assert.equal(fake.statements.some((sql) => sql.includes('DELETE FROM "jeho_own"."app_settings"')), true);
    assert.equal(fake.statements.some((sql) => sql.includes('pg_advisory_unlock')), true);
    assert.equal(fake.isReleased(), true);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
    if (previousAllowlist === undefined) delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
    else process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = previousAllowlist;
  }
});

test('daily task retention deletes only generated expired task keys in bounded batches on verified staging', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  const fake = fakeDataSource('jeho-staging', 2);
  try {
    const deleted = await runDailyTaskStateRetention(fake.dataSource);
    assert.equal(deleted, 2);
    const sql = fake.statements.find((statement) => statement.includes('DELETE FROM "jeho_own"."app_settings"'));
    assert.ok(sql);
    assert.match(sql, /chat_task_\(peers\|paid\|session\)/);
    assert.match(sql, /host_room_\(invite\|invite_count\|dwell\)/);
    assert.match(sql, /task_\(claims\|progress\)/);
    assert.match(sql, /CURRENT_DATE - 14/);
    assert.match(sql, /LIMIT 2000/);
    assert.match(sql, /"updatedAt" ASC/);
    assert.equal(fake.statements.some((statement) => statement.includes('VACUUM (ANALYZE) "jeho_own"."app_settings"')), true);
    assert.equal(fake.statements.some((statement) => statement.includes('pg_advisory_unlock')), true);
    assert.equal(fake.isReleased(), true);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
  }
});
