import { DataSource, QueryRunner } from 'typeorm';

/**
 * Conservative JEHO database maintenance. It works with any database name
 * as long as the application schema is "jeho_own".
 *
 * Eligible cleanup only:
 * - OTP codes: expired for at least 7 days.
 * - Room seat requests/invites: expired for at least 1 day.
 * - Daily task state keys: date-stamped keys older than 3 UTC days.
 *
 * Financial records, gifts, chat, notifications, users, rooms and moderation
 * history are intentionally never touched. VACUUM (not FULL) makes deleted
 * space reusable inside PostgreSQL without an exclusive table lock.
 */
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

export async function runStagingDatabaseCleanup(dataSource: DataSource): Promise<void> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;

  try {
    await runner.connect();
    const [database] = await runner.query(
      'SELECT current_database() AS database_name',
    );

    if (!database?.database_name) {
      console.log('[JEHO DB maintenance] Skipped: PostgreSQL did not report a current database name.');
      return;
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true || lockRows?.[0]?.locked === 't';
    if (!lockAcquired) {
      console.log('[JEHO DB maintenance] Another instance owns the cleanup lock; skipping this pass.');
      return;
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
    // Inspect the actual default-tablespace database directory. This is the
    // missing half of the accounting: pg_database_size can include relation
    // files that are no longer represented by a live pg_class entry. Read-only.
    try {
      const databaseFiles = await runner.query(\`
        WITH db AS (
          SELECT oid::text AS database_oid
          FROM pg_database
          WHERE datname = current_database()
        ),
        files AS (
          SELECT
            f.name AS file_name,
            (pg_stat_file('base/' || db.database_oid || '/' || f.name)).size::bigint AS file_bytes,
            regexp_replace(
              regexp_replace(f.name, '(_fsm|_vm|_init)
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const databaseBytes = Number(databaseSize?.database_bytes || 0);
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB maintenance] Read-only database-wide physical relation accounting:', JSON.stringify({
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
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB maintenance] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB maintenance] Live temporary-file listing unavailable (diagnostic only):',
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
    console.log('[JEHO DB maintenance] Largest JEHO tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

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

    let otpDeleted = 0;
    let signalsDeleted = 0;
    let taskKeysDeleted = 0;

    if (tables?.otp_codes_ready === true || tables?.otp_codes_ready === 't') {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true || tables?.room_seat_signals_ready === 't') {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    // Daily task state is stored as app_settings keys ending in YYYY-MM-DD.
    // Keep a 3-day grace window for late UTC requests/retries, then delete only
    // these exact known key families in bounded batches. Never match general
    // app settings, task definitions, or non-date-scoped settings.
    if (tables?.app_settings_ready === true || tables?.app_settings_ready === 't') {
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
        const rows = await runner.query(
          `WITH expired_keys AS (
             SELECT ctid
             FROM "jeho_own"."app_settings"
             WHERE "key" ~ '^(task_claims|task_progress|chat_task_peers|chat_task_paid|chat_task_session|host_room_invite|host_room_invite_count|host_room_dwell)_.+_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
               AND substring("key" from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date
                   < ((now() AT TIME ZONE 'UTC')::date - 3)
             ORDER BY "updatedAt" ASC
             LIMIT ${BATCH_SIZE}
           )
           DELETE FROM "jeho_own"."app_settings" AS target
           USING expired_keys
           WHERE target.ctid = expired_keys.ctid
           RETURNING 1`,
        );
        const deleted = Array.isArray(rows) ? rows.length : 0;
        taskKeysDeleted += deleted;
        if (deleted < BATCH_SIZE) break;
      }
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }
    if (taskKeysDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
    }

    console.log(
      `[JEHO DB maintenance] Pass complete for database ${database.database_name}. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}; expired daily task keys removed: ${taskKeysDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass; freed pages are reusable by PostgreSQL and are not guaranteed to shrink the provider's allocated volume.`,
    );
  } catch (error) {
    console.error(
      '[JEHO DB maintenance] JEHO database maintenance pass failed safely:',
      error instanceof Error ? error.message : String(error),
    );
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
, ''),
              '\\.[0-9]+
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const databaseBytes = Number(databaseSize?.database_bytes || 0);
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB maintenance] Read-only database-wide physical relation accounting:', JSON.stringify({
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
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB maintenance] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB maintenance] Live temporary-file listing unavailable (diagnostic only):',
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
    console.log('[JEHO DB maintenance] Largest JEHO tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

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

    let otpDeleted = 0;
    let signalsDeleted = 0;
    let taskKeysDeleted = 0;

    if (tables?.otp_codes_ready === true || tables?.otp_codes_ready === 't') {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true || tables?.room_seat_signals_ready === 't') {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    // Daily task state is stored as app_settings keys ending in YYYY-MM-DD.
    // Keep a 3-day grace window for late UTC requests/retries, then delete only
    // these exact known key families in bounded batches. Never match general
    // app settings, task definitions, or non-date-scoped settings.
    if (tables?.app_settings_ready === true || tables?.app_settings_ready === 't') {
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
        const rows = await runner.query(
          `WITH expired_keys AS (
             SELECT ctid
             FROM "jeho_own"."app_settings"
             WHERE "key" ~ '^(task_claims|task_progress|chat_task_peers|chat_task_paid|chat_task_session|host_room_invite|host_room_invite_count|host_room_dwell)_.+_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
               AND substring("key" from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date
                   < ((now() AT TIME ZONE 'UTC')::date - 3)
             ORDER BY "updatedAt" ASC
             LIMIT ${BATCH_SIZE}
           )
           DELETE FROM "jeho_own"."app_settings" AS target
           USING expired_keys
           WHERE target.ctid = expired_keys.ctid
           RETURNING 1`,
        );
        const deleted = Array.isArray(rows) ? rows.length : 0;
        taskKeysDeleted += deleted;
        if (deleted < BATCH_SIZE) break;
      }
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }
    if (taskKeysDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
    }

    console.log(
      `[JEHO DB maintenance] Pass complete for database ${database.database_name}. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}; expired daily task keys removed: ${taskKeysDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass; freed pages are reusable by PostgreSQL and are not guaranteed to shrink the provider's allocated volume.`,
    );
  } catch (error) {
    console.error(
      '[JEHO DB maintenance] JEHO database maintenance pass failed safely:',
      error instanceof Error ? error.message : String(error),
    );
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
,
              ''
            ) AS filenode
          FROM db
          CROSS JOIN LATERAL pg_ls_dir('base/' || db.database_oid) AS f(name)
          WHERE f.name ~ '^[0-9]+(\\.[0-9]+)?(_fsm|_vm|_init)?
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const databaseBytes = Number(databaseSize?.database_bytes || 0);
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB maintenance] Read-only database-wide physical relation accounting:', JSON.stringify({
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
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB maintenance] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB maintenance] Live temporary-file listing unavailable (diagnostic only):',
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
    console.log('[JEHO DB maintenance] Largest JEHO tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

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

    let otpDeleted = 0;
    let signalsDeleted = 0;
    let taskKeysDeleted = 0;

    if (tables?.otp_codes_ready === true || tables?.otp_codes_ready === 't') {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true || tables?.room_seat_signals_ready === 't') {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    // Daily task state is stored as app_settings keys ending in YYYY-MM-DD.
    // Keep a 3-day grace window for late UTC requests/retries, then delete only
    // these exact known key families in bounded batches. Never match general
    // app settings, task definitions, or non-date-scoped settings.
    if (tables?.app_settings_ready === true || tables?.app_settings_ready === 't') {
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
        const rows = await runner.query(
          `WITH expired_keys AS (
             SELECT ctid
             FROM "jeho_own"."app_settings"
             WHERE "key" ~ '^(task_claims|task_progress|chat_task_peers|chat_task_paid|chat_task_session|host_room_invite|host_room_invite_count|host_room_dwell)_.+_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
               AND substring("key" from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date
                   < ((now() AT TIME ZONE 'UTC')::date - 3)
             ORDER BY "updatedAt" ASC
             LIMIT ${BATCH_SIZE}
           )
           DELETE FROM "jeho_own"."app_settings" AS target
           USING expired_keys
           WHERE target.ctid = expired_keys.ctid
           RETURNING 1`,
        );
        const deleted = Array.isArray(rows) ? rows.length : 0;
        taskKeysDeleted += deleted;
        if (deleted < BATCH_SIZE) break;
      }
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }
    if (taskKeysDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
    }

    console.log(
      `[JEHO DB maintenance] Pass complete for database ${database.database_name}. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}; expired daily task keys removed: ${taskKeysDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass; freed pages are reusable by PostgreSQL and are not guaranteed to shrink the provider's allocated volume.`,
    );
  } catch (error) {
    console.error(
      '[JEHO DB maintenance] JEHO database maintenance pass failed safely:',
      error instanceof Error ? error.message : String(error),
    );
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

        )
        SELECT
          file_name,
          file_bytes,
          pg_filenode_relation(0::oid, filenode::oid)::text AS relation_name
        FROM files
        ORDER BY file_bytes DESC
      \`);
      const fileBytes = (databaseFiles || []).reduce(
        (sum: number, row: Record<string, unknown>) => sum + Number(row.file_bytes || 0),
        0,
      );
      const unmappedFiles = (databaseFiles || []).filter(
        (row: Record<string, unknown>) => !row.relation_name,
      );
      const unmappedBytes = unmappedFiles.reduce(
        (sum: number, row: Record<string, unknown>) => sum + Number(row.file_bytes || 0),
        0,
      );
      console.log('[JEHO DB maintenance] Read-only database directory file inventory:', JSON.stringify({
        database: database.database_name,
        relationFileCount: (databaseFiles || []).length,
        relationFileBytes: fileBytes,
        mappedToLiveCatalogBytes: fileBytes - unmappedBytes,
        unmappedFileCount: unmappedFiles.length,
        unmappedFileBytes: unmappedBytes,
        largestUnmappedFiles: unmappedFiles.slice(0, 30).map((row: Record<string, unknown>) => ({
          file: row.file_name,
          bytes: Number(row.file_bytes || 0),
        })),
      }));
    } catch (directoryDiagnosticError) {
      console.log('[JEHO DB maintenance] Database-directory inventory unavailable (read-only diagnostic; permissions may be restricted):',
        directoryDiagnosticError instanceof Error ? directoryDiagnosticError.message : String(directoryDiagnosticError));
    }

    const [tempActivity] = await runner.query(`
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const databaseBytes = Number(databaseSize?.database_bytes || 0);
    const relationBytes = (relationStorage || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.physical_bytes || 0),
      0,
    );
    console.log('[JEHO DB maintenance] Read-only database-wide physical relation accounting:', JSON.stringify({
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
    }));

    // Live temp-file listing may require pg_monitor/superuser privileges.
    // It is strictly diagnostic and must never prevent cleanup from proceeding.
    try {
      const [liveTempFiles] = await runner.query(`
        SELECT COUNT(*)::int AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      console.log('[JEHO DB maintenance] Read-only live temporary-file usage:', JSON.stringify({
        files: Number(liveTempFiles?.file_count || 0),
        bytes: Number(liveTempFiles?.file_bytes || 0),
      }));
    } catch (diagnosticError) {
      console.log('[JEHO DB maintenance] Live temporary-file listing unavailable (diagnostic only):',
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
    console.log('[JEHO DB maintenance] Largest JEHO tables (read-only bytes/dead-row estimates):',
      JSON.stringify((topTables || []).map((row: Record<string, unknown>) => ({
        table: row.table_name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        estimatedDeadTuples: Number(row.estimated_dead_tuples || 0),
      }))));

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

    let otpDeleted = 0;
    let signalsDeleted = 0;
    let taskKeysDeleted = 0;

    if (tables?.otp_codes_ready === true || tables?.otp_codes_ready === 't') {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals_ready === true || tables?.room_seat_signals_ready === 't') {
      signalsDeleted = await deleteExpiredInBatches(
        runner,
        'room_seat_signals',
        'expiresAt',
        "INTERVAL '1 day'",
      );
    }

    // Daily task state is stored as app_settings keys ending in YYYY-MM-DD.
    // Keep a 3-day grace window for late UTC requests/retries, then delete only
    // these exact known key families in bounded batches. Never match general
    // app settings, task definitions, or non-date-scoped settings.
    if (tables?.app_settings_ready === true || tables?.app_settings_ready === 't') {
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
        const rows = await runner.query(
          `WITH expired_keys AS (
             SELECT ctid
             FROM "jeho_own"."app_settings"
             WHERE "key" ~ '^(task_claims|task_progress|chat_task_peers|chat_task_paid|chat_task_session|host_room_invite|host_room_invite_count|host_room_dwell)_.+_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
               AND substring("key" from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date
                   < ((now() AT TIME ZONE 'UTC')::date - 3)
             ORDER BY "updatedAt" ASC
             LIMIT ${BATCH_SIZE}
           )
           DELETE FROM "jeho_own"."app_settings" AS target
           USING expired_keys
           WHERE target.ctid = expired_keys.ctid
           RETURNING 1`,
        );
        const deleted = Array.isArray(rows) ? rows.length : 0;
        taskKeysDeleted += deleted;
        if (deleted < BATCH_SIZE) break;
      }
    }

    if (otpDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."otp_codes"');
    }
    if (signalsDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."room_seat_signals"');
    }
    if (taskKeysDeleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
    }

    console.log(
      `[JEHO DB maintenance] Pass complete for database ${database.database_name}. Expired OTP rows removed: ${otpDeleted}; expired room-seat signals removed: ${signalsDeleted}; expired daily task keys removed: ${taskKeysDeleted}. VACUUM/ANALYZE runs only on tables changed in this pass; freed pages are reusable by PostgreSQL and are not guaranteed to shrink the provider's allocated volume.`,
    );
  } catch (error) {
    console.error(
      '[JEHO DB maintenance] JEHO database maintenance pass failed safely:',
      error instanceof Error ? error.message : String(error),
    );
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
