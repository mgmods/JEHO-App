const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { Client } = require('pg');

const TEST_DATABASE = 'jeho_storage_index_test';

function config(database) {
  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME || process.env.DB_USER || 'jeho_test',
    password: process.env.DB_PASSWORD || 'jeho_test_password',
    database,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  };
}

async function runSetup() {
  const env = {
    ...process.env,
    DATABASE_URL: '',
    DB_DATABASE: TEST_DATABASE,
    DB_NAME: TEST_DATABASE,
    JEHO_STORAGE_INDEXES_ENABLED: 'true',
    JEHO_DB_CLEANUP_BACKUP_VERIFIED: 'true',
    JEHO_DB_CLEANUP_ALLOWED_DATABASES: TEST_DATABASE,
  };
  const result = spawnSync(process.execPath, [path.join(__dirname, 'ensure-storage-indexes.js')], {
    cwd: path.join(__dirname, '..'),
    env,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`Index setup command failed (status=${result.status}).\n${result.stdout || ''}\n${result.stderr || ''}`);
  }
}

async function assertIndexes(client) {
  const result = await client.query(`
    SELECT idx.relname AS name, i.indisvalid AS valid, i.indisready AS ready,
           pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_class idx
    JOIN pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_index i ON i.indexrelid = idx.oid
    WHERE ns.nspname = 'jeho_own'
      AND idx.relname::text = ANY($1::text[])
    ORDER BY idx.relname
  `, [[
    'idx_notifications_user_created_at',
    'idx_notifications_user_type_created_at',
    'idx_notifications_user_unread_created_at',
    'idx_otp_codes_expires_at',
    'idx_room_seat_signals_expires_at',
  ]]);
  if (result.rows.length !== 5 || result.rows.some((row) => row.valid !== true || row.ready !== true)) {
    throw new Error(`Expected five valid/ready storage indexes; got ${JSON.stringify(result.rows)}`);
  }
  const userCreated = result.rows.find((row) => row.name === 'idx_notifications_user_created_at');
  if (!String(userCreated?.definition || '').includes('"userId"') ||
      !String(userCreated?.definition || '').includes('"createdAt"')) {
    throw new Error('Notification index definition was not repaired to the expected columns.');
  }
}

async function main() {
  const admin = new Client(config(process.env.POSTGRES_DB || 'jeho_test'));
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${TEST_DATABASE}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${TEST_DATABASE}"`);
    const testClient = new Client(config(TEST_DATABASE));
    await testClient.connect();
    try {
      await testClient.query('CREATE SCHEMA "jeho_own"');
      await testClient.query(`
        CREATE TABLE "jeho_own"."notifications" (
          id uuid PRIMARY KEY,
          "userId" uuid NOT NULL,
          type varchar(32) NOT NULL,
          title varchar(128) NOT NULL,
          body text NOT NULL,
          data text,
          "isRead" boolean NOT NULL DEFAULT false,
          "createdAt" timestamptz NOT NULL DEFAULT now()
        )
      `);
      await testClient.query('CREATE TABLE "jeho_own"."otp_codes" (id uuid PRIMARY KEY, "expiresAt" timestamptz NOT NULL)');
      await testClient.query('CREATE TABLE "jeho_own"."room_seat_signals" (id uuid PRIMARY KEY, "expiresAt" timestamptz NOT NULL)');
    } finally {
      await testClient.end();
    }

    await runSetup();
    const verifyClient = new Client(config(TEST_DATABASE));
    await verifyClient.connect();
    try {
      await assertIndexes(verifyClient);
      // A valid but wrong index under the expected name must be repaired, not
      // mistaken for a successful IF NOT EXISTS migration.
      await verifyClient.query('DROP INDEX CONCURRENTLY "jeho_own"."idx_notifications_user_created_at"');
      await verifyClient.query('CREATE INDEX CONCURRENTLY "idx_notifications_user_created_at" ON "jeho_own"."notifications" (type)');
    } finally {
      await verifyClient.end();
    }

    await runSetup();
    const finalClient = new Client(config(TEST_DATABASE));
    await finalClient.connect();
    try {
      await assertIndexes(finalClient);
    } finally {
      await finalClient.end();
    }
    console.log('Storage index setup integration test passed: five indexes valid, rerun safe, mismatched index repaired.');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${TEST_DATABASE}" WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
