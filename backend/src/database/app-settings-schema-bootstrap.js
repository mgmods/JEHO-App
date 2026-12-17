/**
 * Shared app_settings.key uniqueness repair for node-postgres and TypeORM.
 * Duplicate rows are retained; only their key is changed to a deterministic
 * UUID-derived legacy key so the newest row keeps the original key.
 */
function rowsOf(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.rows)) return result.rows;
  throw new TypeError('Unsupported PostgreSQL query result shape.');
}

async function ensureAppSettingsUniqueKeyIndex(executor) {
  const state = rowsOf(await executor.query(`SELECT to_regclass('"jeho_own"."app_settings"') IS NOT NULL AS present`))[0];
  if (!state?.present) return { ready: false, reason: 'table-missing', renamed: 0 };

  const columnRows = rowsOf(await executor.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='jeho_own' AND table_name='app_settings'`));
  const columns = new Set(columnRows.map(row => row.column_name));
  if (!columns.has('id') || !columns.has('key')) {
    return { ready: false, reason: 'required-columns-missing', renamed: 0,
      missingColumns: ['id','key'].filter(name => !columns.has(name)) };
  }

  const order = [
    ...(columns.has('updatedAt') ? ['"updatedAt" DESC NULLS LAST'] : []),
    ...(columns.has('createdAt') ? ['"createdAt" DESC NULLS LAST'] : []),
    '"id" DESC',
  ].join(', ');
  const duplicates = rowsOf(await executor.query(`SELECT "key" FROM "jeho_own"."app_settings" GROUP BY "key" HAVING count(*) > 1`));
  let renamed = 0;
  if (duplicates.length) {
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
  }

  const named = rowsOf(await executor.query(`
    SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_class idx JOIN pg_namespace ns ON ns.oid=idx.relnamespace
    JOIN pg_index i ON i.indexrelid=idx.oid
    WHERE ns.nspname='jeho_own' AND idx.relname='IDX_975c2db59c65c05fd9c6b63a2a'
  `))[0];
  const correctNamed = named?.valid === true
    && /CREATE UNIQUE INDEX/i.test(named.definition || '')
    && /ON\s+"?jeho_own"?\."?app_settings"?\s*\("key"\)/i.test(named.definition || '');
  if (named && !correctNamed) {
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
    await executor.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "IDX_975c2db59c65c05fd9c6b63a2a" ON "jeho_own"."app_settings" ("key")`);
  }
  return { ready: true, reason: 'unique-key-ready', renamed, indexCreated: !uniqueExists };
}

module.exports = { ensureAppSettingsUniqueKeyIndex };
