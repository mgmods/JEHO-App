import { DataSource, QueryRunner } from 'typeorm';

/**
 * Conservative retention cleanup for the JEHO staging database only.
 *
 * Only rows whose own expiry timestamp has passed are eligible:
 * - OTP codes: expired for at least 7 days.
 * - Room seat requests/invites: expired for at least 1 day.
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

export async function runStagingDatabaseCleanup(dataSource: DataSource): Promise<void> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;

  try {
    await runner.connect();
    const [database] = await runner.query(
      'SELECT current_database() AS database_name',
    );

    if (database?.database_name !== STAGING_DATABASE_NAME) {
      console.log(
        `[JEHO DB cleanup] Skipped: connected database is "${database?.database_name || 'unknown'}", not "${STAGING_DATABASE_NAME}".`,
      );
      return;
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) {
      console.log('[JEHO DB cleanup] Another instance owns the cleanup lock; skipping this pass.');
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
    const schemaSizes = await runner.query(`
      SELECT
        n.nspname AS schema_name,
        COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS relation_bytes,
        COALESCE(SUM(pg_relation_size(c.oid)), 0)::bigint AS heap_bytes,
        COALESCE(SUM(pg_indexes_size(c.oid)), 0)::bigint AS index_bytes,
        COUNT(*)::int AS relation_count
      FROM pg_namespace n
      LEFT JOIN pg_class c
        ON c.relnamespace = n.oid
       AND c.relkind IN ('r', 'm')
      WHERE n.nspname NOT LIKE 'pg_toast%'
      GROUP BY n.nspname
      ORDER BY COALESCE(SUM(pg_total_relation_size(c.oid)), 0) DESC
    `);
    const relkindSizes = await runner.query(`
      SELECT
        c.relkind,
        COUNT(*)::int AS relation_count,
        COALESCE(SUM(pg_relation_size(c.oid)), 0)::bigint AS main_fork_bytes
      FROM pg_class c
      WHERE c.relkind IN ('r', 'm', 't', 'i', 'I', 'S')
        AND c.relfilenode <> 0
      GROUP BY c.relkind
      ORDER BY c.relkind
    `);
    const [tempActivity] = await runner.query(`
      SELECT
        COALESCE(temp_files, 0)::bigint AS temp_files,
        COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
        stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const databaseBytes = Number(databaseSize?.database_bytes || 0);
    const schemaRelationBytes = (schemaSizes || []).reduce(
      (sum: number, row: Record<string, unknown>) => sum + Number(row.relation_bytes || 0),
      0,
    );
    console.log('[JEHO DB cleanup] Read-only database-wide storage breakdown:', JSON.stringify({
      database: databaseSize?.database_name,
      databaseBytes,
      allSchemaRelationBytes: schemaRelationBytes,
      unaccountedBytes: Math.max(0, databaseBytes - schemaRelationBytes),
      schemas: (schemaSizes || []).map((row: Record<string, unknown>) => ({
        schema: row.schema_name,
        relationBytes: Number(row.relation_bytes || 0),
        heapBytes: Number(row.heap_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        relationCount: Number(row.relation_count || 0),
      })),
      relationKindsMainFork: (relkindSizes || []).map((row: Record<string, unknown>) => ({
        kind: row.relkind,
        count: Number(row.relation_count || 0),
        bytes: Number(row.main_fork_bytes || 0),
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

    let otpDeleted = 0;
    let signalsDeleted = 0;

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
  } catch (error) {
    console.error(
      '[JEHO DB cleanup] Staging cleanup pass failed safely:',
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
