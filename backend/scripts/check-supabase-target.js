#!/usr/bin/env node
'use strict';

// Read-only Supabase connection and target-schema preflight.
// This script never creates schemas/tables, changes grants, or reads application rows.
const { Client } = require('pg');

function fail(message) {
  console.error(`[JEHO Supabase preflight] BLOCKED: ${message}`);
  process.exitCode = 1;
}

async function main() {
  const projectRef = String(process.env.SUPABASE_PROJECT_REF || '').trim();
  const connectionString = String(process.env.SUPABASE_DATABASE_URL || '').trim();
  if (!/^[a-z0-9]{20,30}$/.test(projectRef)) {
    fail('Set SUPABASE_PROJECT_REF to the expected Supabase project reference.');
    return;
  }
  if (!connectionString) {
    fail('Set SUPABASE_DATABASE_URL. The value is never printed.');
    return;
  }

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    fail('SUPABASE_DATABASE_URL is not a valid URL.');
    return;
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    fail('Only PostgreSQL connection URLs are accepted.');
    return;
  }

  const directHostMatches = parsed.hostname === `db.${projectRef}.supabase.co`;
  const poolerUserMatches = decodeURIComponent(parsed.username) === `postgres.${projectRef}`;
  if (!directHostMatches && !poolerUserMatches) {
    fail('Connection URL does not identify the expected project ref (direct host or project-scoped pooler username).');
    return;
  }
  if (parsed.port === '6543') {
    fail('Transaction pooler port 6543 is not supported by this preflight for JEHO session-level settings/advisory locks. Use direct or session mode.');
    return;
  }

  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 15000,
    statement_timeout: 10000,
    application_name: 'jeho-supabase-readonly-preflight',
  });

  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS database_user,
             current_setting('server_version') AS server_version,
             inet_server_addr()::text AS server_address
    `);
    const schema = await client.query(`
      SELECT n.oid IS NOT NULL AS schema_exists,
             CASE WHEN n.oid IS NULL THEN NULL ELSE pg_get_userbyid(n.nspowner) END AS schema_owner,
             CASE WHEN n.oid IS NULL THEN false ELSE has_schema_privilege(current_user, n.oid, 'CREATE') END AS schema_create,
             CASE WHEN n.oid IS NULL THEN false ELSE has_schema_privilege('anon', n.oid, 'USAGE') END AS anon_usage,
             CASE WHEN n.oid IS NULL THEN false ELSE has_schema_privilege('authenticated', n.oid, 'USAGE') END AS authenticated_usage,
             CASE WHEN n.oid IS NULL THEN false ELSE has_schema_privilege('service_role', n.oid, 'USAGE') END AS service_role_usage,
             CASE WHEN n.oid IS NULL THEN 0 ELSE
               (SELECT count(*)::int FROM pg_class c
                WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m','S','f'))
             END AS object_count,
             CASE WHEN n.oid IS NULL THEN false
                  ELSE has_schema_privilege(current_user, n.oid, 'USAGE') END AS schema_usage
      FROM (SELECT 1) seed
      LEFT JOIN pg_namespace n ON n.nspname = 'jeho_own'
    `);
    const inventory = await client.query(`
      SELECT
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='jeho_own' AND c.relkind IN ('r','p')) AS table_count,
        (SELECT count(*)::int FROM pg_indexes WHERE schemaname='jeho_own') AS index_count,
        (SELECT count(*)::int FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
         WHERE n.nspname='jeho_own' AND t.typtype='e') AS enum_count
    `);
    const tableList = await client.query(`
      SELECT c.relname AS table_name
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='jeho_own' AND c.relkind IN ('r','p')
      ORDER BY c.relname
    `);
    let nonEmptyTables = [];
    for (const row of tableList.rows) {
      const safeName = String(row.table_name).replace(/"/g, '""');
      const count = await client.query(`SELECT count(*)::bigint AS row_count FROM "jeho_own"."${safeName}"`);
      if (BigInt(count.rows[0].row_count) !== 0n) nonEmptyTables.push(row.table_name);
    }
    const publicTables = await client.query(`
      SELECT count(*)::int AS table_count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
    `);
    const extensions = await client.query(`
      SELECT e.extname, n.nspname AS schema_name
      FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname IN ('uuid-ossp','pgcrypto') ORDER BY e.extname
    `);
    await client.query('ROLLBACK');

    const db = identity.rows[0];
    const target = schema.rows[0];
    const versionMajor = Number(String(db.server_version).split('.')[0]);
    console.log('[JEHO Supabase preflight] Connection: OK');
    console.log(`Project ref: ${projectRef}`);
    console.log(`Database: ${db.database_name}`);
    console.log(`PostgreSQL: ${db.server_version}`);
    console.log(`Connection host: ${parsed.hostname} (credentials hidden)`);
    console.log(`Existing public tables: ${publicTables.rows[0].table_count} (left untouched)`);
    console.log(`jeho_own schema exists: ${target.schema_exists}`);
    console.log(`jeho_own owner: ${target.schema_owner || 'missing'}`);
    console.log(`jeho_own objects: ${target.object_count}`);
    console.log(`jeho_own tables/indexes/enums: ${inventory.rows[0].table_count}/${inventory.rows[0].index_count}/${inventory.rows[0].enum_count}`);
    console.log(`jeho_own non-empty tables: ${nonEmptyTables.length}`);
    console.log(`jeho_own USAGE/CREATE for current user: ${target.schema_usage}/${target.schema_create}`);
    console.log(`jeho_own exposed-role USAGE (anon/authenticated/service_role): ${target.anon_usage}/${target.authenticated_usage}/${target.service_role_usage}`);
    console.log(`Required extensions present: ${extensions.rows.map(x => `${x.extname}@${x.schema_name}`).join(', ') || 'none'}`);

    if (versionMajor < 15) {
      fail('Target PostgreSQL version is below the supported JEHO target baseline (15).');
    } else if (!target.schema_exists) {
      fail('The reviewed private jeho_own schema is missing.');
    } else if (Number(inventory.rows[0].table_count) !== 82 || Number(inventory.rows[0].index_count) !== 274 || Number(inventory.rows[0].enum_count) !== 32) {
      fail('jeho_own inventory does not match the reviewed 82-table / 274-index / 32-enum schema snapshot.');
    } else if (nonEmptyTables.length > 0) {
      fail(`Fresh-start check failed: ${nonEmptyTables.length} JEHO tables contain rows. No row contents were read.`);
    } else if (target.schema_owner !== db.database_user || !target.schema_usage || !target.schema_create || target.anon_usage || target.authenticated_usage || target.service_role_usage) {
      fail('jeho_own owner/privileges do not match the isolated private-schema policy.');
    } else if (!extensions.rows.some(x => x.extname === 'uuid-ossp' && x.schema_name === 'extensions')) {
      fail('uuid-ossp must be installed in the extensions schema; the reviewed JEHO DDL expects extensions.uuid_generate_v4().');
    } else {
      console.log('[JEHO Supabase preflight] PASS: connection and project identity verified. This is not a schema/data migration and does not authorize cutover.');
      console.log('[JEHO Supabase preflight] Reviewed JEHO schema is present, all application tables are empty, and public schema was not modified.');
    }
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    fail(error instanceof Error ? error.message : 'Database connection or read-only inspection failed.');
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch(error => fail(error instanceof Error ? error.message : 'Unexpected preflight failure.'));
