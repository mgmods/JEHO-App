import { QueryRunner } from 'typeorm';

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

  // Historical versions could create duplicate cache rows during concurrent
  // refreshes. Preserve the newest row for each cache key before enforcing
  // uniqueness. This table is a disposable projection rebuilt from source data.
  await runner.query(`
    DELETE FROM "jeho_own"."ranking_snapshots" older
    USING "jeho_own"."ranking_snapshots" newer
    WHERE older.period = newer.period
      AND older.category = newer.category
      AND older."periodKey" = newer."periodKey"
      AND older."targetId" = newer."targetId"
      AND (
        older."createdAt" < newer."createdAt"
        OR (older."createdAt" = newer."createdAt" AND older.id::text < newer.id::text)
      )
  `);

  await runner.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS "uq_ranking_snapshot_scope_target"
    ON "jeho_own"."ranking_snapshots" (period, category, "periodKey", "targetId")
  `);
  await runner.query(`
    CREATE INDEX IF NOT EXISTS "idx_ranking_snapshots_created_at"
    ON "jeho_own"."ranking_snapshots" ("createdAt")
  `);
  console.log('[RankingSnapshotBootstrap] Unique ranking cache key and update timestamp are ready.');
}
