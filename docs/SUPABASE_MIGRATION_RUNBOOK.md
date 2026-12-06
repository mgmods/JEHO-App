# JEHO fresh Supabase database — isolated provisioning

## Goal and non-goals

This is a **fresh, empty JEHO database**, not a migration of historical data.

- Never connect to Ghaymah from this workflow.
- Never export, import, copy, or restore old user data.
- Never copy old accounts, passwords, wallet balances, diamonds, gifts, transactions, agency data, rooms, chat, logs, or media references.
- Never alter the live Ghaymah deployment, its database, Firebase, Redis, audio provider, or Android runtime configuration.
- Never merge this branch or cut over the app without a separate explicit authorization.
- Preserve the existing Supabase `public`, `auth`, and `storage` objects. Provision only the isolated `jeho_own` schema.

## Supabase target verified on 2026-12-06

- Project: `JEHOO`
- Ref: `nxptedmacsdqnehcatpi`
- Region: `eu-west-1`
- PostgreSQL: `17.11`
- Private schema: `jeho_own`, owner `postgres`
- Current private-schema object count: `0`
- `anon`, `authenticated`, and `service_role` have no USAGE on `jeho_own`.
- Existing `public` tables were not changed.

## Schema source and validation

- TypeORM entity registry: `backend/src/database/entities`.
- Runtime-only SQL: `backend/database/supabase/10-runtime-additions.sql`.
- Private-schema guard: `backend/database/supabase/00-private-schema.sql`.
- Combined schema snapshot: `backend/database/supabase/generated/jeho_own.full-schema.sql`.
- The deployed private schema was independently verified at 82 tables and 274 indexes. Do not infer the live inventory from an older generated SQL declaration count.
- The snapshot is generated and validated on disposable PostgreSQL 17 CI databases only. The successful codegen/second-database validation run is recorded in GitHub Actions.
- Provisioning SQL is schema-only: it must contain no INSERT/COPY statements and all 82 application tables must contain zero rows immediately after provisioning. No app settings, catalog rows, demo users, wallets, or historical data are seeded.

## Safety rules

1. Never use TypeORM `synchronize: true` against Supabase, staging, or production. The seed command now blocks remote database seeding unless `JEHO_ALLOW_REMOTE_SEED=true` is explicitly supplied for a separately reviewed bootstrap.
2. Never restore the old PostgreSQL 16 `database/schema.sql` dump.
3. Before applying the snapshot, re-check that `jeho_own` is empty and owned by `postgres`, and that no API roles have schema access.
4. Apply only the reviewed full-schema SQL to `jeho_own`. It must not create or modify objects in `public`, `auth`, or `storage`.
5. Verify the resulting table/index/constraint counts, foreign keys, extensions, schema grants, and that all application tables contain zero rows immediately after provisioning.
6. Run backend compatibility tests and read-only schema checks before any app connection is changed.
7. Safe retention cleanup is opt-in via `JEHO_SAFE_DB_CLEANUP=true` and an exact `JEHO_SAFE_DB_CLEANUP_DATABASE` allowlist. It may delete only OTP rows expired for 7 days and room-seat signals expired for 1 day, in bounded batches. Wallets, payments, gifts, chat, notifications, users, rooms, and moderation/audit history are excluded. The Supabase example keeps cleanup disabled by default until the target is provisioned and backend tests pass.
8. Do not connect or deploy the live JEHO app to this database until the user separately approves that cutover. No APK, Ghaymah, Firebase, Redis, LiveKit/Zego, or login configuration is changed by this preparation work.

## Current status

- Private schema `jeho_own` is provisioned with 82 empty application tables, 274 indexes, and 32 enum types; zero application rows were verified.
- Existing `public` schema remains untouched.
- A seeded Fruit Wheel app-settings INSERT was found in the generated snapshot and removed; the workflow now rejects INSERT/COPY statements and checks every application table has zero rows on the disposable verification database.
- Remote seed execution is blocked by default.
- Automatic cleanup is now explicitly gated by an opt-in flag and exact database-name allowlist; only expired OTP and room-seat signal rows are eligible.
- Latest branch head `ae066835b9556a9d71fa78cc530296ae7ecb55f9` passed all five GitHub Actions workflows: backend/dashboard build, games integrity, JEHO-OWN backend/dashboard checks, dependency security, and Android Universal APK build.
- No historical data has been transferred; no live app cutover or deployment has happened.
