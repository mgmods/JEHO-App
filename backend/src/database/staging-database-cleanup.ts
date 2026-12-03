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
        DELETE FROM "jeho_own"." ${tableName}"
        USING expired_rows
        WHERE "jeho_own"." ${tableName}".ctid = expired_rows.ctid
        RETURNING 1
      `.replaceAll('"jeho_own"." ', '"jeho_own"."'),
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
    const [tables] = await runner.query(`
      SELECT
        to_regclass('"jeho_own"."otp_codes"') IS NOT NULL AS otp_codes,
        to_regclass('"jeho_own"."room_seat_signals"') IS NOT NULL AS room_seat_signals
    `);

    let otpDeleted = 0;
    let signalsDeleted = 0;

    if (tables?.otp_codes === true) {
      otpDeleted = await deleteExpiredInBatches(
        runner,
        'otp_codes',
        'expiresAt',
        "INTERVAL '7 days'",
      );
    }
    if (tables?.room_seat_signals === true) {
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
