require('reflect-metadata');
const { Client } = require('pg');
const { spawn } = require('child_process');
const { inspectJehoSchemaForProvisioning } = require('./jeho-empty-schema-guard');
const { startDashboardProxy } = require('./start-dashboard-proxy');
const { getMetadataArgsStorage } = require('typeorm');
const jehoEntities = require('../dist/database/entities');

function getJehoEntityTableNames() {
  const targets = new Set(Object.values(jehoEntities).filter((value) => typeof value === 'function'));
  return [...new Set(
    getMetadataArgsStorage().tables
      .filter((table) => targets.has(table.target))
      .map((table) => String(table.name || table.target?.name || '').trim())
      .filter(Boolean),
  )];
}

/**
 * Recover tables stranded in public by older JEHO deployments before the
 * production readiness gate runs. The API cannot perform its own adoption
 * because start-production intentionally refuses to launch Nest while core
 * jeho_own tables are missing. This only moves tables whose names belong to
 * compiled JEHO entities; rows, OIDs, indexes and FK references are preserved.
 */
async function adoptLegacyPublicEntityTables(client) {
  const tableNames = getJehoEntityTableNames();
  if (!tableNames.length) {
    throw new Error('JEHO entity metadata was not available for safe legacy-schema adoption.');
  }

  await client.query('CREATE SCHEMA IF NOT EXISTS "jeho_own"');
  const candidates = await client.query(`
    SELECT legacy.relname
    FROM pg_class legacy
    JOIN pg_namespace legacy_ns ON legacy_ns.oid=legacy.relnamespace
    LEFT JOIN pg_namespace target_ns ON target_ns.nspname='jeho_own'
    LEFT JOIN pg_class target ON target.relname=legacy.relname
      AND target.relnamespace=target_ns.oid
      AND target.relkind IN ('r','p')
    WHERE legacy_ns.nspname='public'
      AND legacy.relkind IN ('r','p')
      AND legacy.relname = ANY($1::text[])
      AND target.oid IS NULL
  `, [tableNames]);
  if (!candidates.rows.length) return { moved: [], conflicts: [], deferred: false };

  const lock = await client.query(
    'SELECT pg_try_advisory_lock($1, $2) AS locked',
    [741902611, 99],
  );
  if (lock.rows[0]?.locked !== true) {
    console.warn('[JEHO-OWN startup] Legacy table adoption deferred: shared schema migration lock is busy.');
    return { moved: [], conflicts: [], deferred: true };
  }

  const moved = [];
  const conflicts = [];
  try {
    await client.query("SET lock_timeout = '250ms'");
    await client.query("SET statement_timeout = '15s'");
    for (const row of candidates.rows) {
      const tableName = String(row.relname);
      const safeName = tableName.replace(/"/g, '""');
      const [state] = (await client.query(`
        SELECT
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='jeho_own' AND c.relname=$1 AND c.relkind IN ('r','p')
          ) AS target_exists,
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public' AND c.relname=$1 AND c.relkind IN ('r','p')
          ) AS legacy_exists
      `, [tableName])).rows;

      if (state.target_exists || !state.legacy_exists) continue;

      // If this table's FK still points at a public parent that already has a
      // separate jeho_own copy, leave it untouched rather than creating a
      // cross-schema split between the live entity and its legacy parent.
      const blockers = await client.query(`
        SELECT parent.relname
        FROM pg_constraint fk
        JOIN pg_class child ON child.oid=fk.conrelid
        JOIN pg_namespace child_ns ON child_ns.oid=child.relnamespace
        JOIN pg_class parent ON parent.oid=fk.confrelid
        JOIN pg_namespace parent_ns ON parent_ns.oid=parent.relnamespace
        WHERE fk.contype='f'
          AND child_ns.nspname='public' AND child.relname=$1
          AND parent_ns.nspname='public'
          AND EXISTS (
            SELECT 1 FROM pg_class target_parent
            JOIN pg_namespace target_ns ON target_ns.oid=target_parent.relnamespace
            WHERE target_ns.nspname='jeho_own'
              AND target_parent.relname=parent.relname
              AND target_parent.relkind IN ('r','p')
          )
      `, [tableName]);
      if (blockers.rows.length) {
        conflicts.push(tableName);
        console.warn('[JEHO-OWN startup] Left legacy table in public because its FK references a separate jeho_own parent:', tableName);
        continue;
      }

      try {
        await client.query(`ALTER TABLE "public"."${safeName}" SET SCHEMA "jeho_own"`);
        moved.push(tableName);
        console.log('[JEHO-OWN startup] Adopted legacy public table into jeho_own:', tableName);
      } catch (error) {
        conflicts.push(tableName);
        console.warn('[JEHO-OWN startup] Could not safely adopt legacy table; will retry readiness later:', JSON.stringify({
          table: tableName,
          code: error?.code || null,
          message: error?.message || String(error),
        }));
      }
    }
  } finally {
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
    await client.query('SELECT pg_advisory_unlock($1, $2)', [741902611, 99]).catch(() => undefined);
  }

  if (moved.length || conflicts.length) {
    console.log('[JEHO-OWN startup] Legacy adoption summary:', JSON.stringify({ moved, conflicts }));
  }
  return { moved, conflicts, deferred: false };
}


/**
 * Resolve legacy app_settings duplicate keys before TypeORM creates its unique
 * index. Every displaced row is archived transactionally before retaining the
 * newest value, so no setting row is silently discarded.
 */
async function archiveAndResolveDuplicateAppSettings(client) {
  const exists = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='jeho_own' AND c.relname='app_settings'
        AND c.relkind IN ('r','p')
    ) AS present
  `);
  if (exists.rows[0]?.present !== true) return { archived: 0, resolved: false, reason: 'table-missing' };

  const lock = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [741902611, 99]);
  if (lock.rows[0]?.locked !== true) return { archived: 0, resolved: false, reason: 'migration-lock-busy' };

  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    const duplicateCount = await client.query(`
      SELECT count(*)::int AS count FROM (
        SELECT "key" FROM "jeho_own"."app_settings"
        GROUP BY "key" HAVING count(*) > 1
      ) duplicates
    `);
    const count = Number(duplicateCount.rows[0]?.count || 0);
    if (!count) {
      await client.query('COMMIT');
      inTransaction = false;
      return { archived: 0, resolved: true, reason: 'no-duplicates' };
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS "jeho_own"."app_settings_duplicate_archive" AS
      SELECT s."id", s."key", s."value", s."description",
             s."createdAt", s."updatedAt",
             now()::timestamptz AS archived_at,
             'duplicate-key-preserved-before-unique-index'::text AS archive_reason
      FROM "jeho_own"."app_settings" s WHERE false
    `);
    const archived = await client.query(`
      WITH ranked AS (
        SELECT s."id", s."key", s."value", s."description",
               s."createdAt", s."updatedAt",
               row_number() OVER (
                 PARTITION BY s."key"
                 ORDER BY s."updatedAt" DESC NULLS LAST,
                          s."createdAt" DESC NULLS LAST, s."id" DESC
               ) AS duplicate_rank
        FROM "jeho_own"."app_settings" s
      )
      INSERT INTO "jeho_own"."app_settings_duplicate_archive"
        ("id","key","value","description","createdAt","updatedAt","archived_at","archive_reason")
      SELECT "id","key","value","description","createdAt","updatedAt",
             now(), 'duplicate-key-preserved-before-unique-index'
      FROM ranked WHERE duplicate_rank > 1
      RETURNING "id"
    `);
    await client.query(`
      WITH ranked AS (
        SELECT ctid,
               row_number() OVER (
                 PARTITION BY "key"
                 ORDER BY "updatedAt" DESC NULLS LAST,
                          "createdAt" DESC NULLS LAST, "id" DESC
               ) AS duplicate_rank
        FROM "jeho_own"."app_settings"
      )
      DELETE FROM "jeho_own"."app_settings" settings
      USING ranked
      WHERE settings.ctid=ranked.ctid AND ranked.duplicate_rank > 1
    `);
    await client.query('COMMIT');
    inTransaction = false;
    console.warn('[JEHO-OWN startup] Duplicate app_settings rows archived before unique-index creation:', JSON.stringify({
      duplicateKeys: count, archivedRows: archived.rowCount || 0,
      archiveTable: 'jeho_own.app_settings_duplicate_archive',
      retained: 'most recently updated row per key',
    }));
    return { archived: archived.rowCount || 0, resolved: true, reason: 'duplicates-archived' };
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1, $2)', [741902611, 99]).catch(() => undefined);
  }
}


/**
 * Repair a partially-created JEHO schema before readiness checks.
 * Only absent entity tables are created; existing tables and rows are never
 * synchronized, altered, truncated, or replaced. Foreign keys are attached
 * after all missing parent tables exist.
 */
async function createMissingJehoEntityTables(client) {
  const lock = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [741902611, 99]);
  if (lock.rows[0]?.locked !== true) return { created: [], deferred: true };

  const { DataSource, Table } = require('typeorm');
  const dataSource = new DataSource({
    type: 'postgres',
    ...getDatabaseConnection(),
    schema: 'jeho_own',
    entities: Object.values(jehoEntities).filter((value) => typeof value === 'function'),
    synchronize: false,
    extra: { options: '-c search_path=jeho_own,extensions,public -c lock_timeout=3s -c statement_timeout=90s', max: 1 },
  });
  let initialized = false;
  let runner;
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS "jeho_own"');
    await client.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public');
    await dataSource.initialize();
    initialized = true;
    runner = dataSource.createQueryRunner();
    await runner.connect();

    const missing = [];
    for (const metadata of dataSource.entityMetadatas) {
      if (metadata.tableType === 'view' || metadata.tableType === 'materialized-view') continue;
      const tableName = String(metadata.tableName || '').trim();
      if (!tableName) continue;
      const state = await client.query(
        `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='jeho_own' AND c.relname=$1 AND c.relkind IN ('r','p')) AS present`,
        [tableName],
      );
      if (!state.rows[0]?.present) missing.push(metadata);
    }

    const created = [];
    for (const metadata of missing) {
      const table = Table.create(metadata, dataSource.driver);
      await runner.createTable(table, true, false, true);
      created.push({ metadata, table });
      console.warn('[JEHO-OWN startup] Created missing entity table without changing existing data:', metadata.tableName);
    }
    for (const item of created) {
      if (item.table.foreignKeys?.length) {
        await runner.createForeignKeys(item.metadata.tablePath, item.table.foreignKeys);
      }
    }

    // room_advertisements is a feature-owned table, not a TypeORM entity.
    const users = await client.query(`SELECT to_regclass('"jeho_own"."users"') IS NOT NULL AS present`);
    if (users.rows[0]?.present) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS "jeho_own"."room_advertisements" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          "senderId" uuid NOT NULL REFERENCES "jeho_own"."users"("id") ON DELETE CASCADE,
          "senderName" varchar(128) NOT NULL,
          "senderImageUrl" varchar(512),
          "text" varchar(500) NOT NULL,
          "status" varchar(16) NOT NULL DEFAULT 'queued',
          "queueOrder" bigint NOT NULL DEFAULT 0,
          "startedAt" timestamptz,
          "completedAt" timestamptz,
          "nextEligibleAt" timestamptz,
          "rejectionCode" varchar(64),
          "rejectionReason" varchar(255),
          "idempotencyKey" varchar(128),
          "displayTemplateId" varchar(64),
          "displayDurationMs" integer NOT NULL DEFAULT 9000,
          "displayConfig" jsonb,
          "createdAt" timestamptz NOT NULL DEFAULT now(),
          "updatedAt" timestamptz NOT NULL DEFAULT now()
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS "idx_room_ads_queue" ON "jeho_own"."room_advertisements" ("status","queueOrder","createdAt")');
      await client.query('CREATE INDEX IF NOT EXISTS "idx_room_ads_sender_day" ON "jeho_own"."room_advertisements" ("senderId","createdAt")');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS "uq_room_ads_idempotency" ON "jeho_own"."room_advertisements" ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL');
    }

    console.log('[JEHO-OWN startup] Missing-table repair complete:', JSON.stringify({
      created: created.map((item) => item.metadata.tableName),
      roomAdvertisementsReady: Boolean(users.rows[0]?.present),
    }));
    return { created: created.map((item) => item.metadata.tableName), deferred: false };
  } finally {
    if (runner) await runner.release().catch(() => undefined);
    if (initialized) await dataSource.destroy().catch(() => undefined);
    await client.query('SELECT pg_advisory_unlock($1, $2)', [741902611, 99]).catch(() => undefined);
  }
}

function getDatabaseConnection() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const dbHost = process.env.DB_HOST?.trim();
  const dbUsername = process.env.DB_USERNAME?.trim();
  const dbPassword = process.env.DB_PASSWORD;
  const dbDatabase = process.env.DB_DATABASE?.trim();
  // Ghaymah may retain a stale DATABASE_URL from an old staging service; keep DB_* precedence consistent across startup and NestJS.
  // Prefer the complete, explicitly configured DB_* connection; use URL only
  // when the individual connection fields are not all available.
  if (dbHost && dbUsername && dbPassword && dbDatabase) {
    return {
      host: dbHost,
      port: Number(process.env.DB_PORT || 5432),
      user: dbUsername,
      password: dbPassword,
      database: dbDatabase,
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    };
  }
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    };
  }
  throw new Error('JEHO startup requires DATABASE_URL or complete DB_HOST/DB_PORT/DB_USERNAME/DB_PASSWORD/DB_DATABASE settings.');
}

function logDatabaseConfiguration() {
  console.log('[JEHO-OWN startup] Database configuration:', JSON.stringify({
    DATABASE_URL: Boolean(process.env.DATABASE_URL),
    DB_HOST: Boolean(process.env.DB_HOST),
    DB_PORT: Boolean(process.env.DB_PORT),
    DB_USERNAME: Boolean(process.env.DB_USERNAME),
    DB_PASSWORD: Boolean(process.env.DB_PASSWORD),
    DB_DATABASE: Boolean(process.env.DB_DATABASE),
  }));
}

// Destructive reset is opt-in and runs only once. It drops only the app-owned
// schema, never the PostgreSQL database, public schema, Redis, or voice config.
// A marker inside the recreated schema prevents repeated resets on later restarts.
async function resetSchemaOnceIfRequested() {
  if (process.env.JEHO_OWN_RESET_ONCE !== 'true') return false;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JEHO_OWN_RESET_ONCE is blocked in production to protect live data.');
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('JEHO_OWN_RESET_ONCE requires DATABASE_URL; refusing to guess which database to reset.');
  }

  const client = new Client({ ...getDatabaseConnection(), connectionTimeoutMillis: 8000, query_timeout: 10000 });
  try {
    await client.connect();
    const marker = await client.query(
      "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='jeho_own' AND table_name='__reset_once_marker') AS done",
    );
    if (marker.rows[0]?.done) {
      console.log('[JEHO-OWN startup] One-time schema reset already completed; preserving schema.');
      return false;
    }

    console.warn('[JEHO-OWN startup] JEHO_OWN_RESET_ONCE=true: dropping only schema jeho_own before fresh seed.');
    await client.query('DROP SCHEMA IF EXISTS "jeho_own" CASCADE');
    return true;
  } finally {
    await client.end().catch(() => {});
  }
}

async function markResetCompleted() {
  const client = new Client({ ...getDatabaseConnection(), connectionTimeoutMillis: 8000, query_timeout: 10000 });
  try {
    await client.connect();
    await client.query('CREATE SCHEMA IF NOT EXISTS "jeho_own"');
    await client.query('CREATE TABLE IF NOT EXISTS "jeho_own"."__reset_once_marker" (id integer PRIMARY KEY)');
    await client.query('INSERT INTO "jeho_own"."__reset_once_marker" (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
    console.log('[JEHO-OWN startup] One-time schema reset marked complete.');
  } finally {
    await client.end().catch(() => {});
  }
}


// Explicit, non-destructive first-install provisioning.
// It runs only when JEHO_OWN_PROVISION_EMPTY=true and only against a schema
// proven empty while holding the same global lock used by all runtime migrations.
async function provisionEmptyProductionSchemaIfRequested() {
  if (process.env.JEHO_OWN_PROVISION_EMPTY !== 'true') return false;
  if (process.env.NODE_ENV !== 'production') {
    throw new Error('JEHO_OWN_PROVISION_EMPTY is reserved for an explicit production first install.');
  }

  const connection = getDatabaseConnection();
  // getDatabaseConnection validates the selected connection before any DB work.

  const client = new Client({ ...connection, connectionTimeoutMillis: 8000, query_timeout: 15000 });
  let lockAcquired = false;
  try {
    await client.connect();
    const lock = await client.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [741902611, 99],
    );
    lockAcquired = lock.rows[0]?.locked === true;
    if (!lockAcquired) {
      throw new Error('Another JEHO schema migration/provisioning task is active; first-install provisioning was not started.');
    }

    const knownTables = getJehoEntityTableNames();
    const legacyTables = await client.query(`
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p')
        AND c.relname = ANY($1::text[])
      ORDER BY c.relname
    `, [knownTables]);
    if (legacyTables.rows.length) {
      throw new Error(
        `Refusing empty-schema provisioning because legacy JEHO entity tables already exist in public: ${legacyTables.rows.map((row) => row.relname).join(', ')}. Existing data must be adopted, not shadowed by a fresh schema.`,
      );
    }

    await client.query('CREATE SCHEMA IF NOT EXISTS "jeho_own"');
    // Recover old JEHO tables from public before checking core readiness.
    // Without this preflight the guard would wait forever and Nest's own
    // background migration could never run to perform the same adoption.
    await adoptLegacyPublicEntityTables(client);
    const schemaState = await inspectJehoSchemaForProvisioning(client);

    if (!schemaState.markerExists) {
      if (!schemaState.isEmpty) {
        throw new Error(
          `Refusing first-install provisioning: jeho_own is not empty (relations=${schemaState.relations}, customTypes=${schemaState.customTypes}, routines=${schemaState.routines}) and has no JEHO provisioning marker. Existing/partial data is preserved.`,
        );
      }
      await client.query(`
        CREATE TABLE "jeho_own"."__jeho_provision_state" (
          id integer PRIMARY KEY CHECK (id = 1),
          status varchar(16) NOT NULL CHECK (status IN ('running','complete')),
          started_at timestamptz NOT NULL DEFAULT now(),
          completed_at timestamptz
        )
      `);
      await client.query(
        "INSERT INTO \"jeho_own\".\"__jeho_provision_state\" (id,status) VALUES (1,'running')",
      );
      console.log('[JEHO-OWN startup] Verified empty app schema; created first-install marker.');
    } else {
      if (schemaState.status === 'complete') {
        console.log('[JEHO-OWN startup] First-install provisioning already complete; no schema changes requested.');
        return false;
      }
      if (schemaState.status == null && schemaState.hasUsersTable) {
        console.warn('[JEHO-OWN startup] Provision marker row is missing, but the existing JEHO users table is present; preserving the database and skipping first-install seed.');
        return false;
      }
      if (schemaState.status !== 'running') {
        throw new Error('JEHO provisioning marker is invalid; refusing automatic schema changes.');
      }
      console.warn('[JEHO-OWN startup] Resuming an interrupted, explicitly marked first-install seed.');
    }

    const seedCode = await runProcess('explicit empty-schema provisioning seed', process.execPath, ['dist/database/seed.js']);
    if (seedCode !== 0) {
      throw new Error('First-install seed failed. The schema remains marked running; API startup is blocked and a retry can safely resume this initial seed.');
    }
    await client.query(
      'UPDATE "jeho_own"."__jeho_provision_state" SET status = \'complete\', completed_at = now() WHERE id = 1',
    );
    console.log('[JEHO-OWN startup] First-install provisioning completed and marked complete.');
    return true;
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [741902611, 99]).catch(() => undefined);
    }
    await client.end().catch(() => {});
  }
}

async function terminateStaleJehoSessions() {
  const connection = getDatabaseConnection();
  if (!(connection.connectionString || (connection.host && connection.user && connection.password && connection.database))) {
    throw new Error('JEHO startup cannot clean stale sessions: incomplete database connection settings.');
  }

  const client = new Client({
    ...connection,
    connectionTimeoutMillis: 8000,
    query_timeout: 5000,
    application_name: 'jeho-own-session-recovery',
  });
  try {
    await client.connect();
    // Recover only JEHO's own abandoned application/bootstrap sessions. This is
    // intentionally scoped by application_name and current database/user; it
    // never touches unrelated PostgreSQL services.
    const result = await client.query(`
      SELECT
        activity.pid,
        activity.application_name,
        activity.state,
        activity.xact_start,
        LEFT(COALESCE(activity.query, ''), 240) AS query,
        pg_terminate_backend(activity.pid) AS terminated
      FROM pg_stat_activity AS activity
      WHERE activity.pid <> pg_backend_pid()
        AND activity.datname = current_database()
        AND activity.usename = current_user
        AND (
          (
            activity.application_name IN ('jeho-own-api', 'jeho-own-bootstrap')
            AND activity.state = 'idle'
            AND activity.xact_start IS NULL
            AND activity.state_change < now() - interval '2 minutes'
            AND EXISTS (
              SELECT 1
              FROM pg_locks AS held_lock
              WHERE held_lock.pid = activity.pid
                AND held_lock.locktype = 'advisory'
                AND held_lock.granted
                AND held_lock.classid = 741902611
                AND held_lock.objid = 99
                AND held_lock.objsubid = 2
            )
          )
          OR
          (
            -- A known production incident left this exact agency documentUrls
            -- default DDL active for ~27 hours with application_name unset.
            -- It is metadata-only DDL; if it survives 10 minutes, treat it as
            -- a stale migration session and terminate only that exact operation.
            -- Scope remains this database + this DB role; never kill other work.
            COALESCE(BTRIM(activity.application_name), '') = ''
            AND activity.state = 'active'
            AND activity.xact_start <= now() - interval '10 minutes'
            AND BTRIM(COALESCE(activity.query, '')) ~* '^ALTER[[:space:]]+TABLE[[:space:]]+"?agency_applications"?[[:space:]]+ALTER[[:space:]]+COLUMN[[:space:]]+"?documentUrls"?[[:space:]]+SET[[:space:]]+DEFAULT([[:space:]]|$)'
          )
        )
    `);
    const terminatedRows = result.rows.filter((row) => row.terminated === true);
    const refusedRows = result.rows.filter((row) => row.terminated !== true);
    if (terminatedRows.length) {
      console.warn('[JEHO-OWN startup] Terminated exact stale JEHO PostgreSQL session(s) before application startup:', JSON.stringify(
        terminatedRows.map(({ pid, application_name, state, query, xact_start }) => ({ pid, application_name, state, xact_start, query: String(query || '').slice(0, 240) })),
      ));
    }
    if (refusedRows.length) {
      console.error('[JEHO-OWN startup] PostgreSQL matched stale JEHO session(s) but did not confirm termination; manual DB-side recovery may be required:', JSON.stringify(
        refusedRows.map(({ pid, application_name, state, query, xact_start }) => ({ pid, application_name, state, xact_start, query: String(query || '').slice(0, 240) })),
      ));
    }
    if (!result.rows.length) {
      console.log('[JEHO-OWN startup] No exact stale JEHO PostgreSQL sessions matched recovery rules.');
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function databaseIsReady() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const dbHost = process.env.DB_HOST?.trim();
  const dbUsername = process.env.DB_USERNAME?.trim();
  const dbPassword = process.env.DB_PASSWORD;
  const dbDatabase = process.env.DB_DATABASE?.trim();

  // Support both connection styles used by seed.ts and TypeORM. Previously,
  // when only DB_* variables were configured, this returned false on every
  // cold start and re-ran the full seed before opening the API port.
  if (!databaseUrl && !(dbHost && dbUsername && dbPassword && dbDatabase)) {
    console.error('[JEHO-OWN startup] Database connection settings are incomplete; refusing automatic seed.');
    return null;
  }

  let client;
  try {
    const connection = getDatabaseConnection();
    client = new Client({ ...connection, connectionTimeoutMillis: 8000, query_timeout: 10000 });
    await client.connect();
    const schemaState = await inspectJehoSchemaForProvisioning(client);
    if (
      schemaState.markerExists &&
      schemaState.status !== 'complete' &&
      !(schemaState.status == null && schemaState.hasUsersTable)
    ) {
      console.error('[JEHO-OWN startup] First-install provisioning is incomplete; refusing to start API.');
      return null;
    }
    if (schemaState.markerExists && schemaState.status == null && schemaState.hasUsersTable) {
      console.warn('[JEHO-OWN startup] Ignoring an orphaned empty provision marker: established JEHO schema detected; no seed or data changes will run.');
    }
    // A users table alone is not proof that the production schema is ready.
    // Older partial deployments may have users while core tables are missing;
    // starting Nest in that state floods PostgreSQL with relation-does-not-exist.
    // Never auto-run synchronize/seed against a non-empty production schema.
    const requiredCoreTables = [
      'users',
      'rooms',
      'app_settings',
      'contests',
      'user_cosmetics',
    ];
    const result = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'jeho_own'
         AND table_type = 'BASE TABLE'
         AND table_name = ANY($1::text[])`,
      [requiredCoreTables],
    );
    const present = new Set(result.rows.map((row) => row.table_name));
    const missing = requiredCoreTables.filter((table) => !present.has(table));
    if (missing.length) {
      // A partially provisioned schema must reach Nest's guarded additive
      // migration pass. Blocking here deadlocked recovery: the migrations that
      // adopt/create missing tables live in AppModule and could never execute.
      // Keep truly empty production databases blocked; never seed or synchronize
      // an existing database from this readiness path.
      const relationState = await client.query(
        `SELECT count(*)::int AS count
         FROM information_schema.tables
         WHERE table_schema='jeho_own' AND table_type='BASE TABLE'`,
      );
      const existingRelationCount = Number(relationState.rows[0]?.count || 0);
      if (existingRelationCount > 0) {
        console.warn('[JEHO-OWN startup] Partial production schema detected; allowing Nest to run guarded additive migrations. Missing core tables:', missing.join(', '));
        return true;
      }
      console.error('[JEHO-OWN startup] JEHO schema is empty; refusing automatic production seed. Missing core tables:', missing.join(', '));
      return false;
    }
    console.log('[JEHO-OWN startup] Core schema readiness check: all required tables exist; skipping seed.');
    return true;
  } catch (error) {
    console.error('[JEHO-OWN startup] Database readiness check failed:', JSON.stringify({
      name: error?.name,
      code: error?.code,
      message: error?.message,
    }));
    // null means the DB is unreachable. Do not mistake an outage for an empty database.
    return null;
  } finally {
    if (client) await client.end().catch(() => {});
  }
}



async function runProcess(label, command, args) {
  console.log(`[JEHO-OWN startup] Starting ${label}...`);
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: process.env,
  });

  return new Promise((resolve) => {
    child.once('error', (error) => {
      console.error(`[JEHO-OWN startup] Failed to start ${label}:`, error?.message || error);
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      console.log(`[JEHO-OWN startup] ${label} exited:`, JSON.stringify({
        code,
        signal,
      }));
      resolve(code ?? 1);
    });
  });
}

async function main() {
  // Keep the admin dashboard reachable while Nest/TypeORM performs database
  // initialization. The public listener serves /admin/* itself and proxies
  // API + Socket.IO traffic to the internal Nest port once it is available.
  const publicPort = Number(process.env.PORT || 3000);
  const apiPort = Number(process.env.JEHO_API_INTERNAL_PORT || (publicPort + 1));
  process.env.PORT = String(apiPort);
  startDashboardProxy({ publicPort, apiPort, publicDir: require('path').join(process.cwd(), 'public') });
  console.log(`[JEHO-OWN startup] Dashboard proxy listening on :${publicPort}; API will bind on :${apiPort}.`);

  logDatabaseConfiguration();

  // Session recovery is best-effort on managed PostgreSQL. Some providers do not
  // grant pg_signal_backend to the application role; that must not prevent an
  // otherwise healthy API from starting. Database connectivity is still checked
  // immediately below, and runtime migrations retain their advisory-lock guard.
  try {
    await terminateStaleJehoSessions();
  } catch (error) {
    console.warn('[JEHO-OWN startup] Stale-session cleanup was unavailable; continuing with guarded startup:', JSON.stringify({
      name: error?.name,
      code: error?.code,
      message: error?.message,
    }));
  }
  // Recover legacy JEHO tables before readiness checks. Without this preflight,
  // databaseIsReady blocks NestJS before the app-level migration can adopt them.
  try {
    const adoptionClient = new Client({ ...getDatabaseConnection(), connectionTimeoutMillis: 8000, query_timeout: 20000 });
    try {
      await adoptionClient.connect();
      const adoption = await adoptLegacyPublicEntityTables(adoptionClient);
      const tableRepair = await createMissingJehoEntityTables(adoptionClient);
      const settingsRecovery = await archiveAndResolveDuplicateAppSettings(adoptionClient);
      console.log('[JEHO-OWN startup] Pre-readiness schema recovery completed:', JSON.stringify({ adoption, tableRepair, settingsRecovery }));
    } finally {
      await adoptionClient.end().catch(() => undefined);
    }
  } catch (error) {
    // Preserve the existing retry behavior for transient DB outages. The
    // readiness loop below remains authoritative and will keep API offline.
    console.warn('[JEHO-OWN startup] Pre-readiness legacy adoption unavailable; readiness will retry safely:', JSON.stringify({
      name: error?.name,
      code: error?.code,
      message: error?.message,
    }));
  }

  await provisionEmptyProductionSchemaIfRequested();
  const resetWasRequested = await resetSchemaOnceIfRequested();
  if (resetWasRequested) {
    const seedCode = await runProcess('fresh database seed', process.execPath, ['dist/database/seed.js']);
    if (seedCode !== 0) {
      console.error('[JEHO-OWN startup] Fresh seed failed; API will not start.');
      process.exit(seedCode);
    }
    await markResetCompleted();
    console.log('[JEHO-OWN startup] Fresh seed completed successfully.');
  } else {
    let ready = await databaseIsReady();
    // In production, keep the public dashboard listener alive during a
    // transient DB outage or incomplete first-install schema. Never auto-seed
    // or mutate a live production database to make the dashboard appear.
    while (process.env.NODE_ENV === 'production' && ready !== true) {
      console.error(ready === null
        ? '[JEHO-OWN startup] Database is unavailable; dashboard stays online while API startup retries.'
        : '[JEHO-OWN startup] Production schema is not ready; refusing automatic seed and retrying safely.');
      await new Promise((resolve) => setTimeout(resolve, 15000));
      // Retry legacy adoption on every readiness pass: the shared advisory lock
      // may have been held by another migration during the initial preflight.
      try {
        const retryClient = new Client({ ...getDatabaseConnection(), connectionTimeoutMillis: 8000, query_timeout: 20000 });
        try {
          await retryClient.connect();
          const adoption = await adoptLegacyPublicEntityTables(retryClient);
          const tableRepair = await createMissingJehoEntityTables(retryClient);
          const settingsRecovery = await archiveAndResolveDuplicateAppSettings(retryClient);
          if (adoption.moved.length || adoption.conflicts.length || adoption.deferred || tableRepair.created.length || tableRepair.deferred || settingsRecovery.archived || !settingsRecovery.resolved) {
            console.log('[JEHO-OWN startup] Retried pre-readiness schema recovery:', JSON.stringify({ adoption, tableRepair, settingsRecovery }));
          }
        } finally {
          await retryClient.end().catch(() => undefined);
        }
      } catch (error) {
        console.warn('[JEHO-OWN startup] Legacy adoption retry unavailable; will retry with database readiness:', JSON.stringify({
          name: error?.name,
          code: error?.code,
          message: error?.message,
        }));
      }
      ready = await databaseIsReady();
    }
    if (ready) {
      console.log('[JEHO-OWN startup] Database ready — skipping seed.');
    } else {
      console.log('[JEHO-OWN startup] Development database is not initialized — running seed.');
      const seedCode = await runProcess('database seed', process.execPath, ['dist/database/seed.js']);
      if (seedCode !== 0) {
        console.error('[JEHO-OWN startup] Seed failed; API will not start.');
        process.exit(seedCode);
      }
      console.log('[JEHO-OWN startup] Seed completed successfully.');
    }
  }


  const app = spawn(process.execPath, ['dist/main.js'], {
    stdio: 'inherit',
    env: { ...process.env, PORT: String(apiPort) },
  });

  const forward = (signal) => app.kill(signal);
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));

  app.once('error', (error) => {
    console.error('[JEHO-OWN startup] Failed to start API process:', error?.message || error);
    process.exit(1);
  });
  app.on('exit', (code, signal) => {
    console.error('[JEHO-OWN startup] API process exited:', JSON.stringify({ code, signal }));
    process.exit(code ?? (signal ? 1 : 0));
  });
}

main().catch((error) => {
  console.error('[JEHO-OWN startup] Fatal startup error:', JSON.stringify({
    name: error?.name,
    code: error?.code,
    message: error?.message,
  }));
  process.exit(1);
});
