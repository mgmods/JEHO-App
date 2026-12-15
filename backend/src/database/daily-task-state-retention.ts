import { DataSource, QueryRunner } from 'typeorm';

const DEFAULT_CLEANUP_DATABASE = 'jeho-staging';
const CLEANUP_LOCK_NAMESPACE = 774211;
const CLEANUP_LOCK_ID = 39;
const BATCH_SIZE = 2000;

/**
 * Removes only expired, generated daily-task runtime state from app_settings:
 * task claims/progress, daily chat-task peers/paid/session keys, and daily
 * host-room invite/count/dwell keys. Permanent streak/configuration keys are excluded.
 * It requires both explicit cleanup + verified-backup flags and an exact
 * database allowlist. Staging remains the default; production is eligible only
 * when its exact database name is deliberately added to the allowlist.
 */
export async function runDailyTaskStateRetention(dataSource: DataSource): Promise<number> {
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
            AND table_name = 'app_settings'
            AND column_name = 'key'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'jeho_own'
            AND table_name = 'app_settings'
            AND column_name = 'updatedAt'
        ) AS ready
    `);
    if (ready?.ready !== true) return 0;

    const rows = await runner.query(`
      WITH expired_rows AS (
        SELECT ctid
        FROM "jeho_own"."app_settings"
        WHERE "key" ~ '^(task_(claims|progress)|chat_task_(peers|paid|session))_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9]{4}-[0-9]{2}-[0-9]{2}$|^host_room_invite_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9]{4}-[0-9]{2}-[0-9]{2}$|^host_room_invite_count_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9]{4}-[0-9]{2}-[0-9]{2}$|^host_room_dwell_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          AND substring("key" FROM '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date < CURRENT_DATE - 14
        ORDER BY "updatedAt" ASC
        LIMIT ${BATCH_SIZE}
      )
      DELETE FROM "jeho_own"."app_settings" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    if (deleted > 0) {
      // Reclaim dead tuples for reuse and refresh planner statistics. This does
      // not shrink the provider volume or touch any other app_settings rows.
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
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

          AND substring("key" FROM '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date < CURRENT_DATE - 14
        ORDER BY "updatedAt" ASC
        LIMIT ${BATCH_SIZE}
      )
      DELETE FROM "jeho_own"."app_settings" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    if (deleted > 0) {
      // Reclaim dead tuples for reuse and refresh planner statistics. This does
      // not shrink the provider volume or touch any other app_settings rows.
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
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

          AND substring("key" FROM '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date < CURRENT_DATE - 14
        ORDER BY "updatedAt" ASC
        LIMIT ${BATCH_SIZE}
      )
      DELETE FROM "jeho_own"."app_settings" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    if (deleted > 0) {
      // Reclaim dead tuples for reuse and refresh planner statistics. This does
      // not shrink the provider volume or touch any other app_settings rows.
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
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

          AND substring("key" FROM '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date < CURRENT_DATE - 14
        ORDER BY "updatedAt" ASC
        LIMIT ${BATCH_SIZE}
      )
      DELETE FROM "jeho_own"."app_settings" AS target
      USING expired_rows
      WHERE target.ctid = expired_rows.ctid
      RETURNING 1
    `);
    const deleted = Array.isArray(rows) ? rows.length : 0;
    if (deleted > 0) {
      // Reclaim dead tuples for reuse and refresh planner statistics. This does
      // not shrink the provider volume or touch any other app_settings rows.
      await runner.query('VACUUM (ANALYZE) "jeho_own"."app_settings"');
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
