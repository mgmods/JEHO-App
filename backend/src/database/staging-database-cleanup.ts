import { DataSource, QueryRunner } from 'typeorm';

/**
 * Conservative, bounded JEHO retention maintenance.
 *
 * The allow-list prevents this worker from touching an unrelated database.
 * Override JEHO_CLEANUP_DATABASE_ALLOWLIST when the deployment uses a different
 * database name (comma-separated exact names).
 *
 * Never purge financial ledgers, gift history, private chat, users, wallets,
 * recharge/withdrawal orders, or unresolved moderation records.
 */
const DEFAULT_ALLOWED_DATABASES = ['jeho-staging', 'jeho-mg'];
const CLEANUP_LOCK_NAMESPACE = 774211;
const CLEANUP_LOCK_ID = 38;
const BATCH_SIZE = 1000;
const MAX_BATCHES_PER_TABLE = 5;

type CleanupTable =
  | 'otp_codes'
  | 'room_seat_signals'
  | 'app_settings'
  | 'room_advertisements'
  | 'notifications'
  | 'abuse_logs'
  | 'ranking_snapshots'
  | 'slot_game_sessions';

async function tableExists(runner: QueryRunner, tableName: CleanupTable): Promise<boolean> {
  const rows = await runner.query(
    'SELECT to_regclass($1) IS NOT NULL AS ready',
    [`jeho_own.${tableName}`],
  );
  return rows?.[0]?.ready === true;
}

async function deleteInBatches(
  runner: QueryRunner,
  tableName: CleanupTable,
  whereSql: string,
  orderSql: string,
): Promise<number> {
  let totalDeleted = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
    const rows = await runner.query(
      `
        WITH old_rows AS (
          SELECT ctid
          FROM "jeho_own"."${tableName}"
          WHERE ${whereSql}
          ORDER BY ${orderSql}
          LIMIT ${BATCH_SIZE}
        )
        DELETE FROM "jeho_own"."${tableName}" AS target
        USING old_rows
        WHERE target.ctid = old_rows.ctid
        RETURNING 1
      `,
    );
    const deleted = Array.isArray(rows) ? rows.length : 0;
    totalDeleted += deleted;
    if (deleted < BATCH_SIZE) break;
  }
  return totalDeleted;
}

async function compactProcessedWebhookPayloads(runner: QueryRunner): Promise<number> {
  let totalUpdated = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
    const rows = await runner.query(
      `
        WITH old_rows AS (
          SELECT ctid
          FROM "jeho_own"."payment_webhook_events"
          WHERE processed = true
            AND "createdAt" < now() - INTERVAL '180 days'
            AND payload IS NOT NULL
          ORDER BY "createdAt" ASC
          LIMIT ${BATCH_SIZE}
        )
        UPDATE "jeho_own"."payment_webhook_events" AS target
        SET payload = NULL
        FROM old_rows
        WHERE target.ctid = old_rows.ctid
        RETURNING 1
      `,
    );
    const updated = Array.isArray(rows) ? rows.length : 0;
    totalUpdated += updated;
    if (updated < BATCH_SIZE) break;
  }
  return totalUpdated;
}

async function logStorageDiagnostics(runner: QueryRunner, phase: 'before' | 'after'): Promise<void> {
  const [databaseSize] = await runner.query(`
    SELECT current_database() AS database_name,
           pg_database_size(current_database())::bigint AS database_bytes
  `);
  const topTables = await runner.query(`
    SELECT c.relname AS table_name,
           pg_total_relation_size(c.oid)::bigint AS total_bytes,
           pg_relation_size(c.oid)::bigint AS table_bytes,
           pg_indexes_size(c.oid)::bigint AS index_bytes,
           COALESCE(s.n_live_tup, 0)::bigint AS estimated_live_rows,
           COALESCE(s.n_dead_tup, 0)::bigint AS estimated_dead_rows
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
    WHERE n.nspname = 'jeho_own' AND c.relkind IN ('r', 'm')
    ORDER BY pg_total_relation_size(c.oid) DESC
    LIMIT 20
  `);
  console.log(`[JEHO DB maintenance] Storage diagnostics (${phase}):`, JSON.stringify({
    database: databaseSize?.database_name,
    databaseBytes: Number(databaseSize?.database_bytes || 0),
    largestTables: (topTables || []).map((row: Record<string, unknown>) => ({
      table: row.table_name,
      totalBytes: Number(row.total_bytes || 0),
      tableBytes: Number(row.table_bytes || 0),
      indexBytes: Number(row.index_bytes || 0),
      estimatedLiveRows: Number(row.estimated_live_rows || 0),
      estimatedDeadRows: Number(row.estimated_dead_rows || 0),
    })),
  }));
}

export async function runJehoDatabaseCleanup(dataSource: DataSource): Promise<void> {
  const runner = dataSource.createQueryRunner();
  let lockAcquired = false;
  try {
    await runner.connect();
    const [database] = await runner.query('SELECT current_database() AS database_name');
    const configured = String(process.env.JEHO_CLEANUP_DATABASE_ALLOWLIST || '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    const allowedDatabases = new Set(configured.length ? configured : DEFAULT_ALLOWED_DATABASES);
    const databaseName = String(database?.database_name || '');
    if (!allowedDatabases.has(databaseName)) {
      console.log(`[JEHO DB maintenance] Skipped: database "${databaseName || 'unknown'}" is not in the cleanup allow-list.`);
      return;
    }

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) {
      console.log('[JEHO DB maintenance] Another instance owns the cleanup lock; skipping this pass.');
      return;
    }

    await runner.query("SET statement_timeout = '20s'");
    await logStorageDiagnostics(runner, 'before');

    const deleted: Record<string, number> = {};
    const runDelete = async (
      tableName: CleanupTable,
      whereSql: string,
      orderSql: string,
    ) => {
      if (!(await tableExists(runner, tableName))) return;
      deleted[tableName] = await deleteInBatches(runner, tableName, whereSql, orderSql);
    };

    // Expired authentication challenges and transient room-seat requests only.
    await runDelete('otp_codes', '"expiresAt" < now() - INTERVAL \'7 days\'', '"expiresAt" ASC');
    await runDelete('room_seat_signals', '"expiresAt" < now() - INTERVAL \'1 day\'', '"expiresAt" ASC');

    // Daily task/invite scratch state in app_settings. Only exact known prefixes
    // with an ISO date suffix are eligible; permanent configuration stays intact.
    await runDelete(
      'app_settings',
      `CASE
        WHEN "key" ~ '^(task_claims|task_progress|chat_task_peers|chat_task_paid|chat_task_session|host_room_invite|host_room_invite_count|host_room_dwell)_.+_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        THEN substring("key" from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date < (CURRENT_DATE - 30)
        ELSE false
      END`,
      '"updatedAt" ASC',
    );

    // Completed/failed ad history is operational, not a financial ledger.
    // Queued and currently playing advertisements are never eligible.
    await runDelete(
      'room_advertisements',
      `status IN ('completed', 'rejected', 'removed')
       AND "createdAt" < now() - INTERVAL '60 days'`,
      '"createdAt" ASC',
    );

    // Keep unread notifications and the admin CHAT inbox intact. Old read
    // non-chat notifications are bounded to six months.
    await runDelete(
      'notifications',
      `"isRead" = true AND type <> 'chat'
       AND "createdAt" < now() - INTERVAL '180 days'`,
      '"createdAt" ASC',
    );

    // Only resolved security records are eligible; unresolved reports/evidence
    // and all separate report tables are deliberately preserved.
    await runDelete(
      'abuse_logs',
      `resolved = true AND "createdAt" < now() - INTERVAL '180 days'`,
      '"createdAt" ASC',
    );

    await runDelete(
      'ranking_snapshots',
      `"createdAt" < now() - INTERVAL '90 days'`,
      '"createdAt" ASC',
    );

    await runDelete(
      'slot_game_sessions',
      `status = 'ended' AND "endedAt" IS NOT NULL
       AND "endedAt" < now() - INTERVAL '90 days'`,
      '"endedAt" ASC',
    );

    // Preserve webhook idempotency keys forever, but discard old processed
    // payload blobs after 180 days to reduce TOAST storage safely.
    let webhookPayloadsCompacted = 0;
    if (await tableExists(runner, 'payment_webhook_events')) {
      webhookPayloadsCompacted = await compactProcessedWebhookPayloads(runner);
    }

    // VACUUM reuses dead space and refreshes planner stats; it does not promise
    // to shrink the managed volume. It is run only for tables changed above.
    for (const [tableName, count] of Object.entries(deleted)) {
      if (count > 0) {
        await runner.query(`VACUUM (ANALYZE) "jeho_own"."${tableName}"`);
      }
    }
    if (webhookPayloadsCompacted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."payment_webhook_events"');
    }

    console.log('[JEHO DB maintenance] Cleanup pass complete:', JSON.stringify({
      database: databaseName,
      deletedRows: deleted,
      webhookPayloadsCompacted,
      retainedWithoutDeletion: [
        'users', 'wallets', 'wallet_transactions', 'recharge_orders',
        'withdraw_requests', 'gift_sends', 'chat_messages',
        'chat_conversations', 'unread_notifications', 'admin_chat_notifications',
        'unresolved_abuse_logs', 'reports', 'rooms',
      ],
    }));
    await logStorageDiagnostics(runner, 'after');
  } catch (error) {
    console.error(
      '[JEHO DB maintenance] Cleanup pass failed safely:',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await runner.query('RESET statement_timeout').catch(() => undefined);
    if (lockAcquired) {
      await runner.query('SELECT pg_advisory_unlock($1, $2)', [
        CLEANUP_LOCK_NAMESPACE,
        CLEANUP_LOCK_ID,
      ]).catch(() => undefined);
    }
    await runner.release().catch(() => undefined);
  }
}
