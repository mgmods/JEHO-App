import { QueryRunner } from 'typeorm';

const RANKING_DUPLICATE_REPAIR_BATCH_SIZE = 500;

/**
 * Ranking snapshots are rebuildable cache rows, not financial history.
 * Keep one row per period/category/key/target so refreshing a board updates
 * existing rows instead of repeatedly deleting and reinserting the same set.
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

  // Do not run a table-wide self-join DELETE during API startup. Older builds
  // could leave duplicate cache keys; repair only a small, deterministic batch
  // per maintenance pass so WAL growth, row locks and startup work stay bounded.
  const [indexState] = await runner.query(`
    SELECT EXISTS (
      SELECT 1
      FROM pg_index i
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_namespace ns ON ns.oid = idx.relnamespace
      WHERE ns.nspname = 'jeho_own'
        AND idx.relname = 'uq_ranking_snapshot_scope_target'
        AND i.indrelid = '"jeho_own"."ranking_snapshots"'::regclass
        AND i.indisunique = true
        AND i.indisvalid = true
    ) AS index_ready
  `);

  if (indexState?.index_ready !== true) {
    const [duplicateState] = await runner.query(`
      SELECT EXISTS (
        SELECT 1
        FROM "jeho_own"."ranking_snapshots"
        GROUP BY period, category, "periodKey", "targetId"
        HAVING COUNT(*) > 1
      ) AS has_duplicates
    `);

    if (duplicateState?.has_duplicates === true) {
      const removed = await runner.query(`
        WITH ranked_duplicates AS (
          SELECT id
          FROM (
            SELECT id,
              ROW_NUMBER() OVER (
                PARTITION BY period, category, "periodKey", "targetId"
                ORDER BY "createdAt" DESC, id DESC
              ) AS duplicate_rank
            FROM "jeho_own"."ranking_snapshots"
          ) ranked
          WHERE duplicate_rank > 1
          ORDER BY id
          LIMIT ${RANKING_DUPLICATE_REPAIR_BATCH_SIZE}
        )
        DELETE FROM "jeho_own"."ranking_snapshots" target
        USING ranked_duplicates
        WHERE target.id = ranked_duplicates.id
        RETURNING target.id
      `);

      const removedCount = Array.isArray(removed) ? removed.length : 0;
      const [remainingState] = await runner.query(`
        SELECT EXISTS (
          SELECT 1
          FROM "jeho_own"."ranking_snapshots"
          GROUP BY period, category, "periodKey", "targetId"
          HAVING COUNT(*) > 1
        ) AS has_duplicates
      `);

      if (remainingState?.has_duplicates === true) {
        throw new Error(
          `Ranking cache duplicate repair removed ${removedCount} rows (batch limit ${RANKING_DUPLICATE_REPAIR_BATCH_SIZE}); remaining duplicates are deferred to the next guarded maintenance pass.`,
        );
      }
      console.warn(
        `[RankingSnapshotBootstrap] Removed ${removedCount} duplicate rebuildable cache rows in a bounded batch.`,
      );
    }

    await runner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_ranking_snapshot_scope_target"
      ON "jeho_own"."ranking_snapshots" (period, category, "periodKey", "targetId")
    `);
  }

  await runner.query(`
    CREATE INDEX IF NOT EXISTS "idx_ranking_snapshots_created_at"
    ON "jeho_own"."ranking_snapshots" ("createdAt")
  `);
  console.log('[RankingSnapshotBootstrap] Unique ranking cache key and update timestamp are ready.');
}
