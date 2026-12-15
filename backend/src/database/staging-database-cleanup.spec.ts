import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStagingDatabaseCleanup } from './staging-database-cleanup';

function fakeDataSource(databaseName: string) {
  const statements: string[] = [];
  const runner = {
    connect: async () => undefined,
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes('SELECT current_database() AS database_name')) {
        return [{ database_name: databaseName }];
      }
      if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }];
      if (sql.includes('pg_database_size')) {
        return [{ database_name: databaseName, database_bytes: '1024' }];
      }
      if (sql.includes('FROM pg_stat_database')) {
        return [{ temp_files: 0, temp_bytes_since_reset: '0', stats_reset: null }];
      }
      if (sql.includes('FROM pg_ls_tmpdir()')) {
        return [{ file_count: 0, file_bytes: '0' }];
      }
      if (sql.includes('information_schema.columns')) {
        return [{ otp_codes_ready: true, room_seat_signals_ready: true }];
      }
      return [];
    },
    release: async () => undefined,
  };
  return {
    statements,
    dataSource: { createQueryRunner: () => runner } as any,
  };
}

test('cleanup is read-only on staging when the opt-in flag is absent', async () => {
  const previous = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  delete process.env.JEHO_DB_CLEANUP_ENABLED;
  delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const { dataSource, statements } = fakeDataSource('jeho-staging');
  try {
    const result = await runStagingDatabaseCleanup(dataSource);
    assert.equal(result.status, 'disabled');
    assert.equal(result.deleted.otp, 0);
    assert.equal(result.deleted.roomSeatSignals, 0);
    assert.equal(statements.some((sql) => /\bDELETE\s+FROM\b|\bVACUUM\b/i.test(sql)), false);
  } finally {
    if (previous === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previous;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
  }
});

test('production receives read-only size diagnostics but never cleanup', async () => {
  const previous = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const previousAllowlist = process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  const { dataSource, statements } = fakeDataSource('jeho-prod');
  try {
    const result = await runStagingDatabaseCleanup(dataSource);
    assert.equal(result.status, 'skipped');
    assert.equal(result.database, 'jeho-prod');
    assert.equal(statements.some((sql) => /\bDELETE\s+FROM\b|\bVACUUM\b/i.test(sql)), false);
    assert.equal(result.databaseBytes, 1024);
    assert.equal(statements.some((sql) => sql.includes('pg_database_size')), true);
    assert.equal(statements.some((sql) => sql.includes('pg_try_advisory_lock')), true);
  } finally {
    if (previous === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previous;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
    if (previousAllowlist === undefined) delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
    else process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = previousAllowlist;
  }
});

test('production temporary-row cleanup requires exact database allowlist and both safety flags', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const previousAllowlist = process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = 'true';
  process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = 'jeho-staging,jeho-prod';
  const { dataSource, statements } = fakeDataSource('jeho-prod');
  try {
    const result = await runStagingDatabaseCleanup(dataSource);
    assert.equal(result.status, 'completed');
    assert.equal(statements.some((sql) => sql.includes('DELETE FROM "jeho_own"."otp_codes"')), true);
    assert.equal(statements.some((sql) => sql.includes('DELETE FROM "jeho_own"."room_seat_signals"')), true);
    assert.equal(statements.some((sql) => /VACUUM/i.test(sql)), false);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
    if (previousAllowlist === undefined) delete process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES;
    else process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES = previousAllowlist;
  }
});

test('cleanup stays disabled until backup verification is explicitly set', async () => {
  const previousEnabled = process.env.JEHO_DB_CLEANUP_ENABLED;
  const previousBackup = process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  process.env.JEHO_DB_CLEANUP_ENABLED = 'true';
  delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
  const { dataSource, statements } = fakeDataSource('jeho-staging');
  try {
    const result = await runStagingDatabaseCleanup(dataSource);
    assert.equal(result.status, 'disabled');
    assert.equal(statements.some((sql) => /\bDELETE\s+FROM\b|\bVACUUM\b/i.test(sql)), false);
  } finally {
    if (previousEnabled === undefined) delete process.env.JEHO_DB_CLEANUP_ENABLED;
    else process.env.JEHO_DB_CLEANUP_ENABLED = previousEnabled;
    if (previousBackup === undefined) delete process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED;
    else process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED = previousBackup;
  }
});


