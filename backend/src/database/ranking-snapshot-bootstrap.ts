import { QueryRunner } from 'typeorm';

const EXPECTED_RANKING_INDEX =
  'create unique index uq_ranking_snapshot_scope_target on jeho_own.ranking_snapshots using btree (period, category, periodkey, targetid)';

function normalizeIndexDefinition(value: unknown): string {
  return String(value || '').replace(/"/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
}

/**
 * Ranking snapshots are rebuildable cache rows, not financial history.
 * Startup must never delete rows to repair old duplicates: even bounded
 * deletes can repeat on every restart and create avoidable WAL churn.
 *
 * The unique index is installed only when the key is already clean. If old
 * duplicates exist, leave the application running and let an explicit,
 * observable maintenance migration repair them in bounded batches.
 */
export async function ensureRankingSnapshotStorage(runner: QueryRunner): Promise<void> {
  const [state] = await runner.query(
    'SELECT to_regclass($1) IS NOT NULL AS table_exists',
    ['"jeho_own"."ranking_snapshots"'],
  );
  if (!state?.table_exists) {
    console.warn('[RankingSnapshotBootstrap] ranking_snapshots table is not ready; skipping.');
    return;
  }

  await runner.query(`
    ALTER TABLE "jeho_own"."ranking_snapshots"
      ADD COLUMN IF NOT EXISTS "updatedAt" timestamptz NOT NULL DEFAULT now()
  `);

  const [indexState] = await runner.query(`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_namespace ns ON ns.oid = idx.relnamespace
        WHERE ns.nspname = 'jeho_own'
          AND idx.relname = 'uq_ranking_snapshot_scope_target'
          AND i.indrelid = '"jeho_own"."ranking_snapshots"'::regclass
          AND i.indisunique = true
          AND i.indisvalid = true
      ) AS index_ready,
      EXISTS (
        SELECT 1
        FROM pg_class idx
        JOIN pg_namespace ns ON ns.oid = idx.relnamespace
        WHERE ns.nspname = 'jeho_own'
          AND idx.relname = 'uq_ranking_snapshot_scope_target'
      ) AS index_name_exists,
      (
        SELECT pg_get_indexdef(i.indexrelid)
        FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_namespace ns ON ns.oid = idx.relnamespace
        WHERE ns.nspname = 'jeho_own'
          AND idx.relname = 'uq_ranking_snapshot_scope_target'
          AND i.indrelid = '"jeho_own"."ranking_snapshots"'::regclass
        LIMIT 1
      ) AS index_definition
  `);

  const indexDefinitionMatches =
    normalizeIndexDefinition(indexState?.index_definition) === EXPECTED_RANKING_INDEX;
  if (indexState?.index_ready !== true || !indexDefinitionMatches) {
    // An invalid index with this name makes IF NOT EXISTS silently skip the
    // required index. Do not drop/rebuild it during API startup.
    if (indexState?.index_name_exists === true) {
      console.warn(
        '[RankingSnapshotBootstrap] Existing ranking unique-index name is invalid or has an unexpected definition; leaving it untouched for explicit migration.',
      );
    } else {
      const [duplicateState] = await runner.query(`
        SELECT EXISTS (
          SELECT 1
          FROM "jeho_own"."ranking_snapshots"
          GROUP BY period, category, "periodKey", "targetId"
          HAVING COUNT(*) > 1
        ) AS has_duplicates
      `);

      if (duplicateState?.has_duplicates === true) {
        console.warn(
          '[RankingSnapshotBootstrap] Duplicate cache keys detected; skipping unique-index creation without deleting rows. Run the separately gated manual ranking-cache repair command before installing the unique index.',
        );
      } else {
        await runner.query(`
          CREATE UNIQUE INDEX "uq_ranking_snapshot_scope_target"
          ON "jeho_own"."ranking_snapshots" (period, category, "periodKey", "targetId")
        `);
      }
    }
  }

  await runner.query(`
    CREATE INDEX IF NOT EXISTS "idx_ranking_snapshots_created_at"
    ON "jeho_own"."ranking_snapshots" ("createdAt")
  `);
  console.log('[RankingSnapshotBootstrap] Ranking snapshot storage check completed.');
}
