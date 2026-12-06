# JEHO → Supabase database migration (isolated branch)

## Safety boundary

This branch is an isolated migration experiment. It does not change the production branch, Ghaymah deployment, Android configuration, Firebase authentication, Redis, or the current voice provider.

**Do not point the live Ghaymah service at Supabase yet. Do not import the legacy `database/schema.sql` into this project. Do not delete, truncate, reset, or overwrite existing Supabase or Ghaymah objects.**

No production data has been copied and no application cutover has happened.

## Verified target snapshot

Checked on 2026-12-06 using the connected Supabase project tools:

- Project: `JEHOO`
- Project ref: `nxptedmacsdqnehcatpi`
- Region: `eu-west-1`
- PostgreSQL: `17.11`
- Project status: `ACTIVE_HEALTHY`
- Schemas include `public`, `auth`, `storage`, `realtime`, `extensions`, and others.
- `public` currently contains 40 tables.
- The private `jeho_own` schema has been created and verified empty.
- Schema owner is `postgres`; `anon`, `authenticated`, and `service_role` have no `USAGE` on it.
- `uuid-ossp` is installed in Supabase's `extensions` schema; JEHO DDL is normalized to use `extensions.uuid_generate_v4()`.
- `public` remains at 40 tables and was not modified.
- `uuid-ossp` and `pgcrypto` extensions are installed.

The existing `public` tables are not assumed to be disposable or equivalent to the current JEHO backend schema. Leave them untouched.

## What the backend expects

The current NestJS/TypeORM configuration:

- connects to PostgreSQL using `DATABASE_URL` (or individual DB variables);
- uses the dedicated schema `jeho_own`;
- sets search path to `jeho_own,extensions,public`;
- caps the TypeORM pool at 5 connections;
- forces TypeORM `synchronize: false`;
- uses an advisory lock and additive bootstrap code for selected schema maintenance.

The current `database/schema.sql` is a PostgreSQL 16 dump using the old `public` layout. It is **not** a verified, complete export of the current `jeho_own` production schema. It must not be blindly restored into Supabase.

## Connection mode

Use a Supabase **direct** connection if the Ghaymah runtime can reach it. Otherwise test Supavisor **session mode** (normally port 5432).

Do not use Supavisor transaction mode (normally port 6543) for this backend without a separate compatibility change and tests: the backend uses session-scoped settings/search path and PostgreSQL advisory locks. Transaction pooling can break session assumptions.

Keep TLS enabled. Never commit a real connection string, database password, service-role key, or storage secret.

## Preparation order

1. Run the read-only target preflight:
   `cd backend && SUPABASE_PROJECT_REF=nxptedmacsdqnehcatpi SUPABASE_DATABASE_URL='…' npm run check:supabase-target`
2. Generate entity DDL from the 71-entry TypeORM registry using the guarded disposable PostgreSQL 17 codegen workflow. This was successful and produced 71 entity tables.
3. Add the reviewed runtime-only objects in `backend/database/supabase/10-runtime-additions.sql`: agency membership/follows/moderation audit, CP auxiliary tables, moments, and Fruit Wheel tables, plus runtime indexes/constraints. The combined expected schema is 82 tables.
4. Run the combined full-schema validation workflow on a second disposable PostgreSQL 17 database. It applies the full DDL, re-applies the runtime supplement to test idempotency, checks the table count, verifies no public tables are created, and verifies API roles have no schema access.
5. After that CI passes, apply the reviewed DDL only inside the empty private `jeho_own` schema. Do not touch existing `public` tables.
6. Import a verified data export into the isolated target. Preserve wallet balances, wallet transaction history, recharge/withdrawal records, agency accounting, audit records, user IDs, and media references. Financial/audit history is not cleanup data.
7. Compare source and target row counts, key aggregates, constraints, indexes, and representative records. Run backend regression tests.
8. Test Google login, room creation/join, seats, chat, gifts, wallet, recharge, withdrawals, agencies, rankings, admin dashboard, uploads, push notifications, Redis realtime, and room audio.
9. Only after explicit approval, switch the **Ghaymah app's** database environment to the tested Supabase connection and perform a monitored smoke test. Keep the Ghaymah database intact as rollback.
10. Do not merge this branch or deploy it to Ghaymah without separate explicit approval.

## Current blockers

- The private `jeho_own` namespace is provisioned and empty. The 71 entity tables and 11 runtime-only tables are prepared as source DDL but are not yet applied to Supabase.
- The combined 82-table DDL must pass the isolated PostgreSQL 17 verification workflow before application.
- No Ghaymah connection or export is part of this migration path. This is a fresh database and therefore will not contain historical user accounts, balances, or records unless separately imported from a source the user explicitly approves.
- The Supabase project has previously reported security-linter findings in existing public views/functions. Review those separately; do not blindly revoke privileges or rewrite them as part of this migration.

## Rollback

Before any cutover, retain the exact current Ghaymah `DATABASE_URL` in the provider's secret settings (not in Git). Rollback means restoring the prior Ghaymah DB connection and redeploying the previously healthy image. Never delete the source database as part of the migration.
