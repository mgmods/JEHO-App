# JEHO source schema audit for Supabase migration

Date: 2026-12-06  
Scope: static review of the current JEHO source on `experiment/supabase-migration`. This is not a live Ghaymah schema export, and no Ghaymah connection or export is part of this migration path.

## Confirmed application database contract

From `backend/src/app.module.ts` and `backend/src/config/configuration.ts`:

- NestJS + TypeORM + PostgreSQL.
- Dedicated application schema: `jeho_own`.
- Search path: `jeho_own,extensions,public`.
- Runtime TypeORM synchronization is forcibly disabled (`synchronize: false`).
- Application pool is capped at 5 connections; bootstrap pool is 1.
- The application creates the schema and enables `uuid-ossp` if missing.
- Supabase currently has `uuid-ossp` installed in schema `extensions`; the reviewed generated DDL rewrites UUID defaults to `extensions.uuid_generate_v4()` and preflight enforces this extension location.
- Schema maintenance uses PostgreSQL session advisory locks and a pinned QueryRunner connection.
- Startup maintenance is additive/idempotent and uses bounded lock/statement timeouts.

**Connection implication:** Supavisor session mode (port 5432) or a direct PostgreSQL connection is the candidate. Do not use transaction-pooler mode (commonly port 6543): session advisory locks and session-level search_path/settings are part of the current backend contract.

## Entity inventory source

The canonical TypeORM registry is `backend/src/database/entities/index.ts`. It exports the application's persistence entities across these domains:

- users, profiles, devices, OTP, follows, blocks, reports;
- rooms, seats, seat signals, room music, bans, penalties, moderators, access, host follows;
- games, game sessions/items, contests and contest entries;
- plaza events and subscriptions;
- gifts, categories, gift sends, wallets and wallet transactions;
- recharge orders, payment webhook events, recharge agents and withdrawal requests;
- VIP plans and user VIPs;
- agencies, members and applications;
- ranking snapshots;
- conversations, participants, messages and notifications;
- admin users, app settings, abuse logs;
- cosmetics and user cosmetics;
- social requests and profile visits;
- lucky boxes, opens and reward grants;
- drama series, episodes and reactions;
- identity verification and host monthly progress;
- vanity IDs, promo progress, CP relationships/requests/audit/point events;
- badges, user badges, custom gift grants and room advertisements.

A guarded generator was added at `backend/scripts/generate-supabase-entity-schema.js`. GitHub Actions ran it only against a disposable loopback PostgreSQL 17 database and confirmed **71 entity registry entries → 71 tables**. `pg_dump` produced the entity-only DDL artifact; this generator refuses remote hosts and any database except `jeho_schema_codegen`.

## Runtime DDL that must be captured in the migration

The app module and dedicated bootstrap files contain additive DDL. Examples confirmed during this review:

- `room_advertisements`, queue/sender indexes, and default advertisement settings;
- `lucky_boxes.videoUrl`;
- `custom_gift_grants`;
- `gift_sends.expiresAt` and its index;
- `badges` and `user_badges`, including later columns and indexes;
- `moments`, `moment_likes`, `moment_comments`, parent-comment FK and indexes;
- vanity-ID style/target columns;
- profile cover, displayed medals and DM privacy columns;
- additive enum value for moment reports where the matching enum exists.

The reviewed supplement `backend/database/supabase/10-runtime-additions.sql` captures the additional runtime-only tables and constraints, including agency membership/follows/moderation audit, CP memory/reward claims, moments/likes/comments, and Fruit Wheel rounds/bets. It also adds runtime-only indexes and nullable compatibility columns. The combined expected schema is **82 tables** (71 entity tables + 11 runtime tables). The isolated CI workflow applies the combined DDL to a second disposable PostgreSQL 17 database, reapplies the runtime supplement to test idempotency, and checks that no `public` tables are created and API roles cannot use `jeho_own`.

## Critical safety findings

1. **Do not run `backend/src/database/seed.ts` against an existing or production-like target.** It creates the schema/extension and then initializes TypeORM with `synchronize: true`. It is a seed/bootstrap path, not a safe production migration tool.
2. **Do not import `database/schema.sql` as the current source of truth.** It is an older PostgreSQL 16 dump using the legacy `public` layout and has not been reconciled with current `jeho_own` entities/runtime bootstraps.
3. **Do not point the running app at Supabase yet.** The target has 40 existing `public` tables, which remain untouched. A private empty `jeho_own` schema has been provisioned and locked down; application DDL has not yet been applied there.
4. Financial and audit records (wallet transactions, recharge, withdrawal, agency ledgers, payment webhook events and audit history) must be copied and reconciled, never treated as disposable cleanup.
5. The backend's existing TLS configuration uses `rejectUnauthorized: false` when `DB_SSL=true`. The Supabase environment must use verified TLS; this needs a reviewed configuration path rather than silently weakening certificate validation.
6. The target's prior Supabase linter findings concern existing public views/functions. Review those separately; do not blindly revoke or alter them as part of this migration.

## Current verified boundary

- Supabase project `JEHOO` (`nxptedmacsdqnehcatpi`) is PostgreSQL 17.11.
- Private schema `jeho_own` exists, is owned by `postgres`, contains 0 application objects, and grants no `USAGE` to `anon`, `authenticated`, or `service_role`.
- Existing `public` schema still has 40 tables; none were changed.
- The 82-table combined DDL has not yet been applied to Supabase. It is being validated on disposable PostgreSQL 17 in CI.
- No application data has been copied. User accounts, wallet balances, recharge/withdrawal history, agency ledgers, and audit history are not present in the new schema.
- No backend/Android connection was switched, no Ghaymah service was changed, and no deployment or PR merge occurred.

## Remaining verification

- Complete the combined schema CI run and inspect the resulting SQL artifact.
- Apply the reviewed DDL to the empty private `jeho_own` schema only after the combined CI check passes.
- Run TypeORM metadata/schema validation and backend regression tests against the newly provisioned schema.
- Test the required JEHO feature set before any app connection change.
- Any data import is a separate, explicit decision; this current path is a fresh database and does not source data from Ghaymah.

The 20260726 retired-game cleanup SQL is intentionally excluded. Historical SQL migrations are not applied wholesale because some use unqualified names or explicitly target `public`; only current, scoped schema requirements are carried into the isolated DDL.
