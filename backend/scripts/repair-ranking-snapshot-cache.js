require('dotenv').config();
const { Client } = require('pg');

const LOCK_NAMESPACE = 774212;
const LOCK_ID = 41;
const BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 20;
const INDEX_NAME = 'uq_ranking_snapshot_scope_target';
const EXPECTED_INDEX_DEFINITION =
  'create unique index uq_ranking_snapshot_scope_target on jeho_own.ranking_snapshots using btree (period, category, periodkey, targetid)';

function normalizeDefinition(value) {
  return String(value || '').replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}
const EXPECTED_INDEX_DEFINITION =
  'create unique index uq_ranking_snapshot_scope_target on jeho_own.ranking_snapshots using btree (period, category, periodkey, targetid)';

function normalizeDefinition(value) {
  return String(value || '').replace(/"/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
}

function databaseConfig() {
  const explicitFields = Boolean(
    process.env.DB_HOST?.trim() &&
    (process.env.DB_USERNAME?.trim() || process.env.DB_USER?.trim()) &&
    process.env.DB_PASSWORD &&
    (process.env.DB_DATABASE?.trim() || process.env.DB_NAME?.trim()),
  );
  const ssl = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined;
  if (explicitFields) {
    return {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USERNAME || process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_DATABASE || process.env.DB_NAME,
      ssl,
    };
  }
  if (process.env.DATABASE_URL) {
    return { connectionString: process.env.DATABASE_URL, ssl };
  }
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME || process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_DATABASE || process.env.DB_NAME || 'auralive',
    ssl,
  };
}

async function main() {
  if (String(process.env.JEHO_RANKING_CACHE_REPAIR_ENABLED || '').toLowerCase() !== 'true') {
    throw new Error('Set JEHO_RANKING_CACHE_REPAIR_ENABLED=true to run this explicit cache repair.');
  }
  if (String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() !== 'true') {
    throw new Error('Set JEHO_DB_CLEANUP_BACKUP_VERIFIED=true only after a restorable backup has been tested.');
  }

  const allowedDatabases = new Set(
    String(process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES || 'jeho-staging')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const client = new Client(databaseConfig());
  await client.connect();
  let lockAcquired = false;
  try {
    const current = await client.query('SELECT current_database() AS database_name');
    const databaseName = current.rows[0]?.database_name;
    if (!databaseName || !allowedDatabases.has(databaseName)) {
      throw new Error(`Database "${databaseName || 'unknown'}" is not in JEHO_DB_CLEANUP_ALLOWED_DATABASES.`);
    }

    const table = await client.query(
      'SELECT to_regclass($1) IS NOT NULL AS table_exists',
      ['"jeho_own"."ranking_snapshots"'],
    );
    if (table.rows[0]?.table_exists !== true) {
      console.log('[JEHO ranking cache repair] Table is absent; nothing to repair.');
      return;
    }

    const lock = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [LOCK_NAMESPACE, LOCK_ID]);
    lockAcquired = lock.rows[0]?.locked === true;
    if (!lockAcquired) throw new Error('Another ranking cache repair owns the advisory lock.');

    await client.query("SET lock_timeout = '1s'");
    await client.query("SET statement_timeout = '20s'");

    const indexState = await client.query(`
      SELECT
        EXISTS (
          SELECT 1
          FROM pg_index i
          JOIN pg_class idx ON idx.oid = i.indexrelid
          JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = 'jeho_own'
            AND idx.relname = $1
            AND i.indrelid = '"jeho_own"."ranking_snapshots"'::regclass
            AND i.indisunique = true
            AND i.indisvalid = true
        ) AS index_ready,
        EXISTS (
          SELECT 1
          FROM pg_class idx
          JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = 'jeho_own'
            AND idx.relname = $1
        ) AS index_name_exists,
        (
          SELECT pg_get_indexdef(i.indexrelid)
          FROM pg_index i
          JOIN pg_class idx ON idx.oid = i.indexrelid
          JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = 'jeho_own'
            AND idx.relname = $1
            AND i.indrelid = '"jeho_own"."ranking_snapshots"'::regclass
          LIMIT 1
        ) AS index_definition
    `, [INDEX_NAME]);

    const indexDefinitionMatches =
      normalizeDefinition(indexState.rows[0]?.index_definition) === EXPECTED_INDEX_DEFINITION;
    if (indexState.rows[0]?.index_ready === true && indexDefinitionMatches) {
      console.log('[JEHO ranking cache repair] Exact unique cache index is already valid; no changes made.');
      return;
    }

    if (indexState.rows[0]?.index_name_exists === true) {
      // A failed CONCURRENTLY build or an index with an unexpected definition
      // can block the required conflict target. Drop only this exact reserved
      // cache-index name, outside a transaction, before rebuilding.
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "jeho_own"."${INDEX_NAME}"`);
    }

    let totalDeleted = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const result = await client.query(`
        WITH ranked AS (
          SELECT id,
            ROW_NUMBER() OVER (
              PARTITION BY period, category, "periodKey", "targetId"
              ORDER BY "createdAt" DESC, id DESC
            ) AS duplicate_rank
          FROM "jeho_own"."ranking_snapshots"
        ),
        duplicate_batch AS (
          SELECT id
          FROM ranked
          WHERE duplicate_rank > 1
          ORDER BY id
          LIMIT ${BATCH_SIZE}
        )
        DELETE FROM "jeho_own"."ranking_snapshots" AS target
        USING duplicate_batch
        WHERE target.id = duplicate_batch.id
        RETURNING target.id
      `);
      totalDeleted += Number(result.rowCount || 0);
      if (Number(result.rowCount || 0) < BATCH_SIZE) break;
    }

    const remaining = await client.query(`
      SELECT EXISTS (
        SELECT 1
        FROM "jeho_own"."ranking_snapshots"
        GROUP BY period, category, "periodKey", "targetId"
        HAVING COUNT(*) > 1
      ) AS has_duplicates
    `);
    if (remaining.rows[0]?.has_duplicates === true) {
      throw new Error(
        `Removed ${totalDeleted} duplicate cache rows in bounded batches, but duplicates remain. Re-run the repair after reviewing database load; unique index was not created.`,
      );
    }

    if (totalDeleted > 0) {
      await client.query('VACUUM (ANALYZE) "jeho_own"."ranking_snapshots"');
    }
    await client.query(`
      CREATE UNIQUE INDEX CONCURRENTLY "${INDEX_NAME}"
      ON "jeho_own"."ranking_snapshots" (period, category, "periodKey", "targetId")
    `);
    console.log(`[JEHO ranking cache repair] Complete on ${databaseName}; duplicate cache rows removed=${totalDeleted}; unique index created concurrently.`);
  } finally {
    await client.query("RESET lock_timeout").catch(() => undefined);
    await client.query("RESET statement_timeout").catch(() => undefined);
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, LOCK_ID]).catch(() => undefined);
    }
    await client.end();
  }
}

main().catch((error) => {
  console.error('[JEHO ranking cache repair] Failed safely:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
