require('dotenv').config();
const { Client } = require('pg');

const LOCK_NAMESPACE = 774213;
const LOCK_ID = 42;
const INDEXES = [
  {
    name: 'idx_notifications_user_created_at',
    table: 'notifications',
    tableRegclass: '"jeho_own"."notifications"',
    columns: '"userId", "createdAt" DESC',
    expected: 'create index idx_notifications_user_created_at on jeho_own.notifications using btree (userid, createdat desc)',
  },
  {
    name: 'idx_notifications_user_type_created_at',
    table: 'notifications',
    tableRegclass: '"jeho_own"."notifications"',
    columns: '"userId", "type", "createdAt" DESC',
    expected: 'create index idx_notifications_user_type_created_at on jeho_own.notifications using btree (userid, type, createdat desc)',
  },
  {
    name: 'idx_notifications_user_unread_created_at',
    table: 'notifications',
    tableRegclass: '"jeho_own"."notifications"',
    columns: '"userId", "isRead", "createdAt" DESC',
    expected: 'create index idx_notifications_user_unread_created_at on jeho_own.notifications using btree (userid, isread, createdat desc)',
  },
  {
    name: 'idx_otp_codes_expires_at',
    table: 'otp_codes',
    tableRegclass: '"jeho_own"."otp_codes"',
    columns: '"expiresAt"',
    expected: 'create index idx_otp_codes_expires_at on jeho_own.otp_codes using btree (expiresat)',
  },
  {
    name: 'idx_room_seat_signals_expires_at',
    table: 'room_seat_signals',
    tableRegclass: '"jeho_own"."room_seat_signals"',
    columns: '"expiresAt"',
    expected: 'create index idx_room_seat_signals_expires_at on jeho_own.room_seat_signals using btree (expiresat)',
  },
];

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
  if (process.env.DATABASE_URL) return { connectionString: process.env.DATABASE_URL, ssl };
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME || process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_DATABASE || process.env.DB_NAME || 'auralive',
    ssl,
  };
}

function normalizeDefinition(value) {
  return String(value || '').replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

async function main() {
  if (String(process.env.JEHO_STORAGE_INDEXES_ENABLED || '').toLowerCase() !== 'true') {
    throw new Error('Set JEHO_STORAGE_INDEXES_ENABLED=true to run the explicit storage-index setup.');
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

    const lock = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [LOCK_NAMESPACE, LOCK_ID]);
    lockAcquired = lock.rows[0]?.locked === true;
    if (!lockAcquired) throw new Error('Another storage-index setup owns the advisory lock.');

    await client.query("SET lock_timeout = '1s'");
    await client.query("SET statement_timeout = '5min'");

    for (const index of INDEXES) {
      const table = await client.query('SELECT to_regclass($1) IS NOT NULL AS table_exists', [index.tableRegclass]);
      if (table.rows[0]?.table_exists !== true) {
        console.log(`[JEHO storage indexes] Skipped ${index.name}; table ${index.table} is absent.`);
        continue;
      }

      const state = await client.query(`
        SELECT idx.relkind AS relation_kind,
               i.indisvalid AS is_valid,
               i.indisready AS is_ready,
               pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_class idx
        JOIN pg_namespace ns ON ns.oid = idx.relnamespace
        LEFT JOIN pg_index i ON i.indexrelid = idx.oid
        WHERE ns.nspname = 'jeho_own'
          AND idx.relname = $1
      `, [index.name]);

      const currentIndex = state.rows[0];
      if (currentIndex && currentIndex.relation_kind !== 'i') {
        throw new Error(`The reserved index name ${index.name} is occupied by a non-index relation; refusing to alter it.`);
      }
      if (currentIndex?.is_valid === true && currentIndex?.is_ready === true &&
          normalizeDefinition(currentIndex.definition) === index.expected) {
        console.log(`[JEHO storage indexes] ${index.name} is already valid.`);
        continue;
      }

      if (currentIndex) {
        // CONCURRENTLY can leave an invalid index after interruption. Remove
        // only the exact known index name before retrying its definition.
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "jeho_own"."${index.name}"`);
      }

      await client.query(`
        CREATE INDEX CONCURRENTLY "${index.name}"
        ON "jeho_own"."${index.table}" (${index.columns})
      `);
      const verify = await client.query(`
        SELECT i.indisvalid AS is_valid, i.indisready AS is_ready,
               pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_class idx
        JOIN pg_namespace ns ON ns.oid = idx.relnamespace
        JOIN pg_index i ON i.indexrelid = idx.oid
        WHERE ns.nspname = 'jeho_own' AND idx.relname = $1
      `, [index.name]);
      const installed = verify.rows[0];
      if (installed?.is_valid !== true || installed?.is_ready !== true ||
          normalizeDefinition(installed.definition) !== index.expected) {
        throw new Error(`Index ${index.name} did not pass post-create validation.`);
      }
      console.log(`[JEHO storage indexes] Created and verified ${index.name} concurrently.`);
    }
  } finally {
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, LOCK_ID]).catch(() => undefined);
    }
    await client.end();
  }
}

main().catch((error) => {
  console.error('[JEHO storage indexes] Failed safely:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
