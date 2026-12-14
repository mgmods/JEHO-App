import { DataSource, QueryRunner } from 'typeorm';

/**
 * Conservative retention cleanup for the JEHO staging database only.
 *
 * Only rows whose own expiry timestamp has passed are eligible:
 * - OTP codes: expired for at least 7 days.
 * - Room seat requests/invites: expired for at least 1 day.
 * - Per-user daily task progress/claim settings: 14-day grace after their date.
 *
 * Financial records, gifts, chat, notifications, users, rooms and moderation
 * history are intentionally never touched by this job.
 */
const STAGING_DATABASE_NAME = 'jeho-staging';
const CLEANUP_LOCK_NAMESPACE = 774211;
const CLEANUP_LOCK_ID = 38;
const BATCH_SIZE = 2000;
const MAX_BATCHES_PER_TABLE = 5;

async function deleteExpiredInBatches(
  runner: QueryRunner,
  tableName: 'otp_codes' | 'room_seat_signals',
  expiryColumn: 'expiresAt',
  retentionSql: string,
): Promise<number> {
  let totalDeleted = 0;

  for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
    const rows = await runner.query(
      `
        WITH expired_rows AS (
          SELECT ctid
          FROM "jeho_own"."${tableName}"
          WHERE "${expiryColumn}" < now() - ${retentionSql}
          ORDER BY "${expiryColumn}" ASC
          LIMIT ${BATCH_SIZE}
        )
        DELETE FROM "jeho_own"."${tableName}" AS target
        USING expired_rows
        WHERE target.ctid = expired_rows.ctid
        RETURNING 1
      `,
    );
    const deleted = Array.isArray(rows) ? rows.length : 0;
    totalDeleted += deleted;
    if (deleted < BATCH_SIZE) break;
  }

  return totalDeleted;
}

/**
 * Daily task state is stored as app_settings keys:
 * task_claims_<user UUID>_<UTC date> and task_progress_<user UUID>_<UTC date>.
 * These values are disposable after the task day; keep a 14-day grace window.
 * Match the complete generated key shape so ordinary admin/app settings are untouched.
 */
async function deleteExpiredDailyTaskStateInBatches(runner: QueryRunner): Promise<number> {
  let totalDeleted = 0;

  for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
    const rows = await runner.query(`
      WITH expired_rows AS (
        SELECT ctid
        FROM "jeho_own"."app_settings"
        WHERE "key" ~ '^task_(claims|progress)_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9]{4}-[0-9]{2}-[0-9]{2}
  status: 'skipped' | 'disabled' | 'completed' | 'partial' | 'failed';
  database?: string;
  deleted: { otp: number; roomSeatSignals: number; dailyTaskState: number };
  databaseBytes?: number;
  budgetBytes?: number;
  usagePercent?: number | null;
  alertLevel?: 'unconfigured' | 'normal' | 'warning' | 'high' | 'critical';
  reason?: string;
}

export async function runStagingDatabaseCleanup(
  dataSource: DataSource,
): Promise<StagingDatabaseCleanupResult> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;
  let otpDeleted = 0;
  let signalsDeleted = 0;
  let taskStateDeleted = 0;
  let databaseBytes = 0;
  let budgetBytes = Math.max(0, Number(process.env.JEHO_DATABASE_SIZE_BUDGET_BYTES || 0));
  let usagePercent: number | null = null;
  let alertLevel: StagingDatabaseCleanupResult['alertLevel'] = 'unconfigured';

  try {
    await runner.connect();
    const [database] = await runner.query(
      'SELECT current_database() AS database_name',
    );

    if (database?.database_name !== STAGING_DATABASE_NAME) {
      const reason = `Connected database is "${database?.database_name || 'unknown'}", not "${STAGING_DATABASE_NAME}".`;
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0, dailyTaskState: 0 }, reason };
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) {
      const reason = 'Another instance owns the cleanup advisory lock.';
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, reason };
    }

    await runner.query("SET statement_timeout = '20s'");
    // Read-only database-wide accounting. Table totals include indexes and
    // TOAST exactly once. Additional relation-kind and temp-file diagnostics help
    // explain bytes not represented by ordinary table totals.
    const [databaseSize] = await runner.query(`
      SELECT
        pg_database_size(current_database())::bigint AS database_bytes,
        current_database() AS database_name
    `);
    // Count each physical relation exactly once and include all PostgreSQL forks.
    // Unlike pg_total_relation_size(table), this does not double-count indexes/toast
    // when the query also enumerates those physical relations separately.
    const relationStorage = await runner.query(`
      SELECT
        n.nspname AS schema_name,
        c.relkind AS relation_kind,
        COUNT(*)::int AS relation_count,
        COALESCE(SUM(
          pg_relation_size(c.oid, 'main')
          + pg_relation_size(c.oid, 'fsm')
          + pg_relation_size(c.oid, 'vm')
          + pg_relation_size(c.oid, 'init')
        ), 0)::bigint AS physical_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm', 'i', 'I', 't', 'S')
      GROUP BY n.nspname, c.relkind
      ORDER BY SUM(
        pg_relation_size(c.oid, 'main')
        + pg_relation_size(c.oid, 'fsm')
        + pg_relation_size(c.oid, 'vm')
        + pg_relation_size(c.oid, 'init')
      ) DESC
    `);
    const [tempActivity] = await runner.query(`
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    databaseBytes = Number(databaseSize?.database_bytes || 0);
    usagePercent = budgetBytes > 0 ? (databaseBytes / budgetBytes) * 100 : null;
    alertLevel = usagePercent === null ? 'unconfigured' : usagePercent >= 95 ? 'critical' : usagePercent >= 85 ? 'high' : usagePercent >= 70 ? 'warning' : 'normal';
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB cleanup] Read-only database-wide physical relation accounting:', JSON.stringify({
      database: databaseSize?.database_name,
      databaseBytes,
      allPhysicalRelationBytes: relationBytes,
      databaseMinusPhysicalRelationsBytes: databaseBytes - relationBytes,
      relationsBySchemaAndKind: (relationStorage || []).map((row: Record<string, unknown>) => ({
        schema: row.schema_name,
        kind: row.relation_kind,
        count: Number(row.relation_count || 0),
        bytes: Number(row.physical_bytes || 0),
      })),
      tempActivitySinceStatsReset: {
        files: Number(tempActivity?.temp_files || 0),
        bytes: Number(tempActivity?.temp_bytes_since_reset || 0),
        statsReset: tempActivity?.stats_reset || null,
      },
      databaseBudget: { budgetBytes, usagePercent, alertLevel },
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB cleanup] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB cleanup] Live temporary-file listing unavailable (diagnostic only):',
        diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError));
    }

    // Read-only size diagnostics identify the largest JEHO relations.
    // No row contents, account identifiers, or message bodies are read or logged.
    const topTables = await runner.query(`
      SELECT
        c.relname AS table_name,
        pg_total_relation_size(c.oid)::bigint AS total_bytes,
        pg_relation_size(c.oid)::bigint AS table_bytes,
        pg_indexes_size(c.oid)::bigint AS index_bytes,
        COALESCE(s.n_dead_tup, 0)::bigint AS estimated_dead_tuples
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own'
        AND c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 10
    `);
    console.log('[JEHO DB cleanup] Largest staging tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

    // Deletion is opt-in and staging-only. The scheduled task still emits
    // read-only diagnostics while this flag is disabled.
    const cleanupEnabled = String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true';
    const backupVerified = String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true';
    if (!cleanupEnabled || !backupVerified) {
      const reason = 'Deletion is disabled unless both JEHO_DB_CLEANUP_ENABLED=true and JEHO_DB_CLEANUP_BACKUP_VERIFIED=true are explicitly set on staging after a restorable backup has been verified.';
      console.log(`[JEHO DB cleanup] Diagnostics completed; ${reason}`);
      return { status: 'disabled', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
    }

    const [tables] = await runner.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'otp_codes'
            AND column_name = 'expiresAt'
        ) AS otp_codes_ready,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'room_seat_signals'
            AND column_name = 'expiresAt'
        ) AS room_seat_signals_ready,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'app_settings'
            AND column_name = 'key'
        ) AS app_settings_ready
    `);

    if (tables?.otp_codes_ready === true) {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true) {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }
    if (tables?.app_settings_ready === true) {
      taskStateDeleted = await deleteExpiredDailyTaskStateInBatches(runner);
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }
    if (taskStateDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
    }

    console.log(
      `[JEHO DB cleanup] Staging pass complete. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}; expired daily task state rows removed: ${taskStateDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass.`,
    );
    return {
      status: 'completed',
      database: database.database_name,
      deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted, dailyTaskState: taskStateDeleted },
      databaseBytes, budgetBytes, usagePercent, alertLevel,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const status = otpDeleted > 0 || signalsDeleted > 0 || taskStateDeleted > 0 ? 'partial' : 'failed';
    console.error('[JEHO DB cleanup] Staging cleanup pass failed safely:', JSON.stringify({
      status, reason, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted, dailyTaskState: taskStateDeleted },
    }));
    return { status, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted, dailyTaskState: taskStateDeleted }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
  } finally {
    await runner.query('RESET statement_timeout').catch(() => undefined);
    if (lockAcquired) {
      await runner
        .query('SELECT pg_advisory_unlock($1, $2)', [
          CLEANUP_LOCK_NAMESPACE,
          CLEANUP_LOCK_ID,
        ])
        .catch(() => undefined);
    }
    await runner.release().catch(() => undefined);
  }
}

          AND substring("key" FROM '([0-9]{4}-[0-9]{2}-[0-9]{2})
  status: 'skipped' | 'disabled' | 'completed' | 'partial' | 'failed';
  database?: string;
  deleted: { otp: number; roomSeatSignals: number; dailyTaskState: number };
  databaseBytes?: number;
  budgetBytes?: number;
  usagePercent?: number | null;
  alertLevel?: 'unconfigured' | 'normal' | 'warning' | 'high' | 'critical';
  reason?: string;
}

export async function runStagingDatabaseCleanup(
  dataSource: DataSource,
): Promise<StagingDatabaseCleanupResult> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;
  let otpDeleted = 0;
  let signalsDeleted = 0;
  let databaseBytes = 0;
  let budgetBytes = Math.max(0, Number(process.env.JEHO_DATABASE_SIZE_BUDGET_BYTES || 0));
  let usagePercent: number | null = null;
  let alertLevel: StagingDatabaseCleanupResult['alertLevel'] = 'unconfigured';

  try {
    await runner.connect();
    const [database] = await runner.query(
      'SELECT current_database() AS database_name',
    );

    if (database?.database_name !== STAGING_DATABASE_NAME) {
      const reason = `Connected database is "${database?.database_name || 'unknown'}", not "${STAGING_DATABASE_NAME}".`;
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, reason };
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) {
      const reason = 'Another instance owns the cleanup advisory lock.';
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, reason };
    }

    await runner.query("SET statement_timeout = '20s'");
    // Read-only database-wide accounting. Table totals include indexes and
    // TOAST exactly once. Additional relation-kind and temp-file diagnostics help
    // explain bytes not represented by ordinary table totals.
    const [databaseSize] = await runner.query(`
      SELECT
        pg_database_size(current_database())::bigint AS database_bytes,
        current_database() AS database_name
    `);
    // Count each physical relation exactly once and include all PostgreSQL forks.
    // Unlike pg_total_relation_size(table), this does not double-count indexes/toast
    // when the query also enumerates those physical relations separately.
    const relationStorage = await runner.query(`
      SELECT
        n.nspname AS schema_name,
        c.relkind AS relation_kind,
        COUNT(*)::int AS relation_count,
        COALESCE(SUM(
          pg_relation_size(c.oid, 'main')
          + pg_relation_size(c.oid, 'fsm')
          + pg_relation_size(c.oid, 'vm')
          + pg_relation_size(c.oid, 'init')
        ), 0)::bigint AS physical_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm', 'i', 'I', 't', 'S')
      GROUP BY n.nspname, c.relkind
      ORDER BY SUM(
        pg_relation_size(c.oid, 'main')
        + pg_relation_size(c.oid, 'fsm')
        + pg_relation_size(c.oid, 'vm')
        + pg_relation_size(c.oid, 'init')
      ) DESC
    `);
    const [tempActivity] = await runner.query(`
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    databaseBytes = Number(databaseSize?.database_bytes || 0);
    usagePercent = budgetBytes > 0 ? (databaseBytes / budgetBytes) * 100 : null;
    alertLevel = usagePercent === null ? 'unconfigured' : usagePercent >= 95 ? 'critical' : usagePercent >= 85 ? 'high' : usagePercent >= 70 ? 'warning' : 'normal';
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB cleanup] Read-only database-wide physical relation accounting:', JSON.stringify({
      database: databaseSize?.database_name,
      databaseBytes,
      allPhysicalRelationBytes: relationBytes,
      databaseMinusPhysicalRelationsBytes: databaseBytes - relationBytes,
      relationsBySchemaAndKind: (relationStorage || []).map((row: Record<string, unknown>) => ({
        schema: row.schema_name,
        kind: row.relation_kind,
        count: Number(row.relation_count || 0),
        bytes: Number(row.physical_bytes || 0),
      })),
      tempActivitySinceStatsReset: {
        files: Number(tempActivity?.temp_files || 0),
        bytes: Number(tempActivity?.temp_bytes_since_reset || 0),
        statsReset: tempActivity?.stats_reset || null,
      },
      databaseBudget: { budgetBytes, usagePercent, alertLevel },
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB cleanup] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB cleanup] Live temporary-file listing unavailable (diagnostic only):',
        diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError));
    }

    // Read-only size diagnostics identify the largest JEHO relations.
    // No row contents, account identifiers, or message bodies are read or logged.
    const topTables = await runner.query(`
      SELECT
        c.relname AS table_name,
        pg_total_relation_size(c.oid)::bigint AS total_bytes,
        pg_relation_size(c.oid)::bigint AS table_bytes,
        pg_indexes_size(c.oid)::bigint AS index_bytes,
        COALESCE(s.n_dead_tup, 0)::bigint AS estimated_dead_tuples
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own'
        AND c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 10
    `);
    console.log('[JEHO DB cleanup] Largest staging tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

    // Deletion is opt-in and staging-only. The scheduled task still emits
    // read-only diagnostics while this flag is disabled.
    const cleanupEnabled = String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true';
    const backupVerified = String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true';
    if (!cleanupEnabled || !backupVerified) {
      const reason = 'Deletion is disabled unless both JEHO_DB_CLEANUP_ENABLED=true and JEHO_DB_CLEANUP_BACKUP_VERIFIED=true are explicitly set on staging after a restorable backup has been verified.';
      console.log(`[JEHO DB cleanup] Diagnostics completed; ${reason}`);
      return { status: 'disabled', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
    }

    const [tables] = await runner.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'otp_codes'
            AND column_name = 'expiresAt'
        ) AS otp_codes_ready,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'room_seat_signals'
            AND column_name = 'expiresAt'
        ) AS room_seat_signals_ready
    `);

    if (tables?.otp_codes_ready === true) {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true) {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }

    console.log(
      `[JEHO DB cleanup] Staging pass complete. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass.`,
    );
    return {
      status: 'completed',
      database: database.database_name,
      deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted },
      databaseBytes, budgetBytes, usagePercent, alertLevel,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const status = otpDeleted > 0 || signalsDeleted > 0 ? 'partial' : 'failed';
    console.error('[JEHO DB cleanup] Staging cleanup pass failed safely:', JSON.stringify({
      status, reason, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted },
    }));
    return { status, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
  } finally {
    await runner.query('RESET statement_timeout').catch(() => undefined);
    if (lockAcquired) {
      await runner
        .query('SELECT pg_advisory_unlock($1, $2)', [
          CLEANUP_LOCK_NAMESPACE,
          CLEANUP_LOCK_ID,
        ])
        .catch(() => undefined);
    }
    await runner.release().catch(() => undefined);
  }
}
)::date < CURRENT_DATE - 14
        ORDER BY "updatedAt" ASC
        LIMIT ${BATCH_SIZE}
      )
      DELETE FROM "jeho_own"."app_settings" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    totalDeleted += deleted;
    if (deleted < BATCH_SIZE) break;
  }

  return totalDeleted;
}

export interface StagingDatabaseCleanupResult {
  status: 'skipped' | 'disabled' | 'completed' | 'partial' | 'failed';
  database?: string;
  deleted: { otp: number; roomSeatSignals: number; dailyTaskState: number };
  databaseBytes?: number;
  budgetBytes?: number;
  usagePercent?: number | null;
  alertLevel?: 'unconfigured' | 'normal' | 'warning' | 'high' | 'critical';
  reason?: string;
}

export async function runStagingDatabaseCleanup(
  dataSource: DataSource,
): Promise<StagingDatabaseCleanupResult> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;
  let otpDeleted = 0;
  let signalsDeleted = 0;
  let databaseBytes = 0;
  let budgetBytes = Math.max(0, Number(process.env.JEHO_DATABASE_SIZE_BUDGET_BYTES || 0));
  let usagePercent: number | null = null;
  let alertLevel: StagingDatabaseCleanupResult['alertLevel'] = 'unconfigured';

  try {
    await runner.connect();
    const [database] = await runner.query(
      'SELECT current_database() AS database_name',
    );

    if (database?.database_name !== STAGING_DATABASE_NAME) {
      const reason = `Connected database is "${database?.database_name || 'unknown'}", not "${STAGING_DATABASE_NAME}".`;
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, reason };
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) {
      const reason = 'Another instance owns the cleanup advisory lock.';
      console.log(`[JEHO DB cleanup] Skipped: ${reason}`);
      return { status: 'skipped', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, reason };
    }

    await runner.query("SET statement_timeout = '20s'");
    // Read-only database-wide accounting. Table totals include indexes and
    // TOAST exactly once. Additional relation-kind and temp-file diagnostics help
    // explain bytes not represented by ordinary table totals.
    const [databaseSize] = await runner.query(`
      SELECT
        pg_database_size(current_database())::bigint AS database_bytes,
        current_database() AS database_name
    `);
    // Count each physical relation exactly once and include all PostgreSQL forks.
    // Unlike pg_total_relation_size(table), this does not double-count indexes/toast
    // when the query also enumerates those physical relations separately.
    const relationStorage = await runner.query(`
      SELECT
        n.nspname AS schema_name,
        c.relkind AS relation_kind,
        COUNT(*)::int AS relation_count,
        COALESCE(SUM(
          pg_relation_size(c.oid, 'main')
          + pg_relation_size(c.oid, 'fsm')
          + pg_relation_size(c.oid, 'vm')
          + pg_relation_size(c.oid, 'init')
        ), 0)::bigint AS physical_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm', 'i', 'I', 't', 'S')
      GROUP BY n.nspname, c.relkind
      ORDER BY SUM(
        pg_relation_size(c.oid, 'main')
        + pg_relation_size(c.oid, 'fsm')
        + pg_relation_size(c.oid, 'vm')
        + pg_relation_size(c.oid, 'init')
      ) DESC
    `);
    const [tempActivity] = await runner.query(`
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    databaseBytes = Number(databaseSize?.database_bytes || 0);
    usagePercent = budgetBytes > 0 ? (databaseBytes / budgetBytes) * 100 : null;
    alertLevel = usagePercent === null ? 'unconfigured' : usagePercent >= 95 ? 'critical' : usagePercent >= 85 ? 'high' : usagePercent >= 70 ? 'warning' : 'normal';
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB cleanup] Read-only database-wide physical relation accounting:', JSON.stringify({
      database: databaseSize?.database_name,
      databaseBytes,
      allPhysicalRelationBytes: relationBytes,
      databaseMinusPhysicalRelationsBytes: databaseBytes - relationBytes,
      relationsBySchemaAndKind: (relationStorage || []).map((row: Record<string, unknown>) => ({
        schema: row.schema_name,
        kind: row.relation_kind,
        count: Number(row.relation_count || 0),
        bytes: Number(row.physical_bytes || 0),
      })),
      tempActivitySinceStatsReset: {
        files: Number(tempActivity?.temp_files || 0),
        bytes: Number(tempActivity?.temp_bytes_since_reset || 0),
        statsReset: tempActivity?.stats_reset || null,
      },
      databaseBudget: { budgetBytes, usagePercent, alertLevel },
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB cleanup] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB cleanup] Live temporary-file listing unavailable (diagnostic only):',
        diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError));
    }

    // Read-only size diagnostics identify the largest JEHO relations.
    // No row contents, account identifiers, or message bodies are read or logged.
    const topTables = await runner.query(`
      SELECT
        c.relname AS table_name,
        pg_total_relation_size(c.oid)::bigint AS total_bytes,
        pg_relation_size(c.oid)::bigint AS table_bytes,
        pg_indexes_size(c.oid)::bigint AS index_bytes,
        COALESCE(s.n_dead_tup, 0)::bigint AS estimated_dead_tuples
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own'
        AND c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 10
    `);
    console.log('[JEHO DB cleanup] Largest staging tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

    // Deletion is opt-in and staging-only. The scheduled task still emits
    // read-only diagnostics while this flag is disabled.
    const cleanupEnabled = String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true';
    const backupVerified = String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true';
    if (!cleanupEnabled || !backupVerified) {
      const reason = 'Deletion is disabled unless both JEHO_DB_CLEANUP_ENABLED=true and JEHO_DB_CLEANUP_BACKUP_VERIFIED=true are explicitly set on staging after a restorable backup has been verified.';
      console.log(`[JEHO DB cleanup] Diagnostics completed; ${reason}`);
      return { status: 'disabled', database: database?.database_name, deleted: { otp: 0, roomSeatSignals: 0 }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
    }

    const [tables] = await runner.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'otp_codes'
            AND column_name = 'expiresAt'
        ) AS otp_codes_ready,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'room_seat_signals'
            AND column_name = 'expiresAt'
        ) AS room_seat_signals_ready
    `);

    if (tables?.otp_codes_ready === true) {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true) {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }

    console.log(
      `[JEHO DB cleanup] Staging pass complete. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass.`,
    );
    return {
      status: 'completed',
      database: database.database_name,
      deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted },
      databaseBytes, budgetBytes, usagePercent, alertLevel,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const status = otpDeleted > 0 || signalsDeleted > 0 ? 'partial' : 'failed';
    console.error('[JEHO DB cleanup] Staging cleanup pass failed safely:', JSON.stringify({
      status, reason, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted },
    }));
    return { status, deleted: { otp: otpDeleted, roomSeatSignals: signalsDeleted }, databaseBytes, budgetBytes, usagePercent, alertLevel, reason };
  } finally {
    await runner.query('RESET statement_timeout').catch(() => undefined);
    if (lockAcquired) {
      await runner
        .query('SELECT pg_advisory_unlock($1, $2)', [
          CLEANUP_LOCK_NAMESPACE,
          CLEANUP_LOCK_ID,
        ])
        .catch(() => undefined);
    }
    await runner.release().catch(() => undefined);
  }
}
