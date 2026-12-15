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
    // Assert each explicitly anchored host-room key family independently.
    assert.match(sql, /\^host_room_invite_/);
    assert.match(sql, /\^host_room_invite_count_/);
    assert.match(sql, /\^host_room_dwell_/);
    assert.match(sql, /task_\\(claims\\|progress\\)/);
    const matcher = sql.match(/WHERE "key" ~ '([^']+)'/)?.[1];
    assert.ok(matcher);
    const keyPattern = new RegExp(matcher);
    const user = '123e4567-e89b-12d3-a456-426614174000';
    const room = '223e4567-e89b-12d3-a456-426614174000';
    const guest = '323e4567-e89b-12d3-a456-426614174000';
    const day = '2026-11-01';
    for (const key of [
      `task_claims_${user}_${day}`,
      `task_progress_${user}_${day}`,
      `chat_task_peers_${user}_${day}`,
      `chat_task_paid_${user}_${day}`,
      `chat_task_session_${user}_${day}`,
      `host_room_invite_${user}_${guest}_${day}`,
      `host_room_invite_count_${user}_${day}`,
      `host_room_dwell_${room}_${user}_${guest}_${day}`,
    ]) assert.equal(keyPattern.test(key), true, key);
    for (const key of [
      `daily_login_state:${user}`,
      'daily_login_rewards.v1',
      'daily_tasks',
      `host_room_invite_${user}_${day}`,
    ]) assert.equal(keyPattern.test(key), false, key);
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
