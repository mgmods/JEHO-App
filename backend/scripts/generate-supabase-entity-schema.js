#!/usr/bin/env node
'use strict';

// Generate TypeORM entity DDL ONLY against a disposable loopback PostgreSQL database.
// Never point this script at Supabase, Ghaymah, staging, or production.
// This script intentionally refuses remote hosts and any database except jeho_schema_codegen.
require('reflect-metadata');

const { DataSource } = require('typeorm');
const entities = require('../src/database/entities');

function assertDisposableTarget() {
  const raw = String(process.env.JEHO_SCHEMA_CODEGEN_DATABASE_URL || '').trim();
  if (!raw) throw new Error('JEHO_SCHEMA_CODEGEN_DATABASE_URL is required.');
  const url = new URL(raw);
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!allowedHosts.has(url.hostname) || database !== 'jeho_schema_codegen') {
    throw new Error('Refusing schema generation: target must be loopback PostgreSQL database jeho_schema_codegen.');
  }
  if (process.env.JEHO_ALLOW_EPHEMERAL_SCHEMA_CODEGEN !== '1') {
    throw new Error('Set JEHO_ALLOW_EPHEMERAL_SCHEMA_CODEGEN=1 only in the disposable CI job.');
  }
  return raw;
}

async function main() {
  const url = assertDisposableTarget();
  const entityList = Object.values(entities).filter((value) => typeof value === 'function');
  if (entityList.length < 50) throw new Error(`Unexpectedly small entity registry: ${entityList.length}`);

  const dataSource = new DataSource({
    type: 'postgres',
    url,
    schema: 'jeho_own',
    entities: entityList,
    synchronize: false,
    logging: false,
    extra: { max: 1, connectionTimeoutMillis: 10000 },
  });

  try {
    await dataSource.initialize();
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS "jeho_own"');
    const before = await dataSource.query(`
      SELECT count(*)::int AS object_count
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='jeho_own' AND c.relkind IN ('r','p','v','m','S','f')
    `);
    if (Number(before[0].object_count) !== 0) {
      throw new Error('Refusing to synchronize: jeho_own is not empty.');
    }

    await dataSource.synchronize();
    const [counts] = await dataSource.query(`
      SELECT count(*) FILTER (WHERE c.relkind IN ('r','p'))::int AS tables,
             count(*) FILTER (WHERE c.relkind='i')::int AS indexes,
             count(*) FILTER (WHERE c.relkind='S')::int AS sequences
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='jeho_own'
    `);
    const tableNames = await dataSource.query(`
      SELECT tablename FROM pg_tables WHERE schemaname='jeho_own' ORDER BY tablename
    `);
    if (Number(counts.tables) < 50) throw new Error(`Unexpected table count after entity sync: ${counts.tables}`);
    console.log(JSON.stringify({
      status: 'ENTITY_DDL_GENERATED_ON_DISPOSABLE_DATABASE',
      entity_registry_entries: entityList.length,
      tables: Number(counts.tables),
      indexes: Number(counts.indexes),
      sequences: Number(counts.sequences),
      table_names: tableNames.map((row) => row.tablename),
      note: 'This output is TypeORM entity DDL only. Runtime bootstraps and versioned SQL migrations require separate reconciliation.',
    }, null, 2));
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

main().catch((error) => {
  console.error(`[JEHO schema codegen] BLOCKED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
