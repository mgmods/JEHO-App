import { DataSource, QueryRunner } from 'typeorm';

const DEFAULT_CLEANUP_DATABASE = 'jeho-staging';
const CLEANUP_LOCK_NAMESPACE = 774211;
const CLEANUP_LOCK_ID = 40;
const BATCH_SIZE = 2000;

/**
 * Ranking snapshots are rebuildable cache rows, not financial history.
 * Keep daily 14d, weekly 90d and monthly 400d. Run only from scheduled
 * maintenance, with the same explicit database and verified-backup gates
 * as other retention jobs. Each pass deletes at most one bounded batch.
 */
export async function runRankingSnapshotRetention(dataSource: DataSource): Promise<number> {
  const cleanupEnabled = String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true';
  const backupVerified = String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true';
  if (!cleanupEnabled || !backupVerified) return 0;

  const runner: QueryRunner = dataSource.createQueryRunner();
  let connected = false;
  let lockAcquired = false;
  try {
    await runner.connect();
    connected = true;

    const [database] = await runner.query('SELECT current_database() AS database_name');
    const allowedDatabases = new Set(
      String(process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES || DEFAULT_CLEANUP_DATABASE)
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    );
    if (!database?.database_name || !allowedDatabases.has(database.database_name)) return 0;

    const lockRows = await runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = lockRows?.[0]?.locked === true;
    if (!lockAcquired) return 0;

    await runner.query("SET lock_timeout = '250ms'");
    await runner.query("SET statement_timeout = '8s'");

    const [ready] = await runner.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'ranking_snapshots'
            AND column_name = 'period'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'ranking_snapshots'
            AND column_name = 'createdAt'
        ) AS ready
    `);
    if (ready?.ready !== true) return 0;

    const rows = await runner.query(`
      WITH expired_rows AS (
        SELECT ctid
        FROM "jeho_own"."ranking_snapshots"
        WHERE
          ("period" = 'daily' AND "createdAt" < now() - INTERVAL '14 days')
          OR ("period" = 'weekly' AND "createdAt" < now() - INTERVAL '90 days')
          OR ("period" = 'monthly' AND "createdAt" < now() - INTERVAL '400 days')
        ORDER BY "createdAt" ASC
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM "jeho_own"."ranking_snapshots" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    if (deleted > 0) {
      await runner.query('VACUUM (ANALYZE) "jeho_own"."ranking_snapshots"');
      console.info(`[JEHO ranking retention] Removed ${deleted} expired rebuildable cache snapshots.`);
    }
    return deleted;
  } finally {
    if (connected) {
      await runner.query('RESET lock_timeout').catch(() => undefined);
      await runner.query('RESET statement_timeout').catch(() => undefined);
      if (lockAcquired) {
        await runner.query('SELECT pg_advisory_unlock($1, $2)', [
          CLEANUP_LOCK_NAMESPACE,
          CLEANUP_LOCK_ID,
        ]).catch(() => undefined);
      }
    }
    await runner.release().catch(() => undefined);
  }
}
