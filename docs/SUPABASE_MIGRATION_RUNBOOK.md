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
- Current snapshot contains 82 application tables and 126 indexes.
- The snapshot is generated and validated on disposable PostgreSQL 17 CI databases only. The successful codegen/second-database validation run is recorded in GitHub Actions.
- Provisioning SQL is schema-only. Do not include seed rows, old data, legacy backfills, or financial transactions. Application-owned system defaults may be initialized separately by the application after a later approved first startup; they are not historical user data.

## Safety rules

1. Never use TypeORM `synchronize: true` against Supabase, staging, or production. The legacy `backend/src/database/seed.ts` is not a provisioning tool.
2. Never restore the old PostgreSQL 16 `database/schema.sql` dump.
3. Before applying the snapshot, re-check that `jeho_own` is empty and owned by `postgres`, and that no API roles have schema access.
4. Apply only the reviewed full-schema SQL to `jeho_own`. It must not create or modify objects in `public`, `auth`, or `storage`.
5. Verify the resulting table/index/constraint counts, foreign keys, extensions, schema grants, and that all application tables contain zero rows immediately after provisioning.
6. Run backend compatibility tests and read-only schema checks before any app connection is changed.
7. Do not connect or deploy the live JEHO app to this database until the user separately approves that cutover. No APK, Ghaymah, Firebase, Redis, LiveKit/Zego, or login configuration is changed by this preparation work.

## Current status

- Private schema `jeho_own` exists and is empty.
- Full schema snapshot has been generated and passed disposable PostgreSQL 17 validation.
- A seed block was removed so provisioning remains schema-only and data-empty.
- The updated CI run after that removal must pass before applying anything to Supabase.
- No historical data has been transferred; no live app cutover or deployment has happened.
