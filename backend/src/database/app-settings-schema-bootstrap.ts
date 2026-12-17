/**
 * Shared app_settings.key uniqueness repair for node-postgres and TypeORM.
 * Duplicate rows are retained; only their key is changed to a deterministic
 * UUID-derived legacy key so the newest row keeps the original key.
 */
type QueryExecutor = { query(sql: string, parameters?: any[]): Promise<any> };
type DbRow = Record<string, unknown>;

function rowsOf(result: unknown): DbRow[] {
  if (Array.isArray(result)) return result as DbRow[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: DbRow[] }).rows;
  }
  throw new TypeError('Unsupported PostgreSQL query result shape.');
}

export async function ensureAppSettingsUniqueKeyIndex(executor: QueryExecutor) {
  const state = rowsOf(await executor.query(
    `SELECT to_regclass('"jeho_own"."app_settings"') IS NOT NULL AS present`,
  ))[0];
  if (state?.present !== true) return { ready: false, reason: 'table-missing', renamed: 0 };

  const columnRows = rowsOf(await executor.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='jeho_own' AND table_name='app_settings'`,
  ));
  const columns = new Set(columnRows.map(row => String(row.column_name)));
  if (!columns.has('id') || !columns.has('key')) {
    return {
      ready: false,
      reason: 'required-columns-missing',
      renamed: 0,
      missingColumns: ['id', 'key'].filter(name => !columns.has(name)),
    };
  }

  const order = [
    ...(columns.has('updatedAt') ? ['"updatedAt" DESC NULLS LAST'] : []),
    ...(columns.has('createdAt') ? ['"createdAt" DESC NULLS LAST'] : []),
    '"id" DESC',
  ].join(', ');
  const duplicates = rowsOf(await executor.query(
    `SELECT "key" FROM "jeho_own"."app_settings" GROUP BY "key" HAVING count(*) > 1`,
  ));
  let renamed = 0;
  if (duplicates.length) {
    // Archive complete original rows as JSON before changing any key. This
    // remains compatible with older app_settings column layouts.
    await executor.query('BEGIN');
    try {
      await executor.query(`
        CREATE TABLE IF NOT EXISTS "jeho_own"."app_settings_duplicate_archive_v2" (
          "id" uuid PRIMARY KEY,
          "original_key" text NOT NULL,
          "row_data" jsonb NOT NULL,
          "archived_at" timestamptz NOT NULL DEFAULT now(),
          "archive_reason" text NOT NULL
        )
      `);
      await executor.query(`
        WITH ranked AS (
          SELECT "id", "key",
            row_number() OVER (PARTITION BY "key" ORDER BY ${order}) AS position
          FROM "jeho_own"."app_settings"
        )
        INSERT INTO "jeho_own"."app_settings_duplicate_archive_v2"
          ("id","original_key","row_data","archive_reason")
        SELECT settings."id", settings."key", to_jsonb(settings),
          'duplicate-key-preserved-before-unique-index'
        FROM ranked
        JOIN "jeho_own"."app_settings" settings ON settings."id"=ranked."id"
        WHERE ranked.position > 1
        ON CONFLICT ("id") DO NOTHING
      `);
      const changed = rowsOf(await executor.query(`
        WITH ranked AS (
          SELECT "id", row_number() OVER (PARTITION BY "key" ORDER BY ${order}) AS position
          FROM "jeho_own"."app_settings"
        )
        UPDATE "jeho_own"."app_settings" AS settings
        SET "key"='__legacy_dup_' || replace(settings."id"::text, '-', '')
        FROM ranked
        WHERE ranked."id"=settings."id" AND ranked.position > 1
        RETURNING settings."id"
      `));
      renamed = changed.length;
      await executor.query('COMMIT');
    } catch (error) {
      await executor.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  const named = rowsOf(await executor.query(`
    SELECT i.indisvalid AS valid,
           i.indisunique AS unique_index,
           i.indpred IS NULL AS no_predicate,
           i.indnkeyatts AS key_count,
           a.attname AS key_column
    FROM pg_class idx
    JOIN pg_namespace ns ON ns.oid=idx.relnamespace
    JOIN pg_index i ON i.indexrelid=idx.oid
    JOIN pg_class tbl ON tbl.oid=i.indrelid
    LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
    WHERE ns.nspname='jeho_own'
      AND idx.relname='IDX_975c2db59c65c05fd9c6b63a2a'
      AND tbl.relname='app_settings'
  `))[0];
  const correctNamed = named?.valid === true
    && named.unique_index === true
    && named.no_predicate === true
    && Number(named.key_count) === 1
    && named.key_column === 'key';
  if (named && !correctNamed) {
    // Concurrent index DDL must run outside a transaction. Both callers hold
    // the shared JEHO advisory session lock and do not wrap this helper in BEGIN.
    await executor.query('DROP INDEX CONCURRENTLY IF EXISTS "jeho_own"."IDX_975c2db59c65c05fd9c6b63a2a"');
  }

  const uniqueExists = rowsOf(await executor.query(`
    SELECT EXISTS (
      SELECT 1 FROM pg_index i
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
      WHERE i.indrelid='"jeho_own"."app_settings"'::regclass
        AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
        AND i.indnkeyatts=1 AND a.attname='key'
    ) AS present
  `))[0]?.present === true;
  if (!uniqueExists) {
    await executor.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "IDX_975c2db59c65c05fd9c6b63a2a"
      ON "jeho_own"."app_settings" ("key")`);
  }
  return { ready: true, reason: 'unique-key-ready', renamed, indexCreated: !uniqueExists };
}
