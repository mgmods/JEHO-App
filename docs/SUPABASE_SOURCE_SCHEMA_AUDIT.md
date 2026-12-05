# JEHO source schema audit for Supabase migration

Date: 2026-12-06  
Scope: static review of the current repository source on `main`, for the isolated `experiment/supabase-migration` branch. This is not a live Ghaymah schema export.

## Confirmed application database contract

From `backend/src/app.module.ts` and `backend/src/config/configuration.ts`:

- NestJS + TypeORM + PostgreSQL.
- Dedicated application schema: `jeho_own`.
- Search path: `jeho_own,extensions,public`.
- Runtime TypeORM synchronization is forcibly disabled (`synchronize: false`).
- Application pool is capped at 5 connections; bootstrap pool is 1.
- The application creates the schema and enables `uuid-ossp` if missing.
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

This registry is necessary but not sufficient by itself: runtime bootstraps add or extend database objects that are not fully represented by entity decorators.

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

This is an illustrative confirmed list, not a complete migration manifest. Continue auditing the rest of `app.module.ts`, all database bootstrap modules, and all one-off migration scripts before producing executable DDL.

## Critical safety findings

1. **Do not run `backend/src/database/seed.ts` against an existing or production-like target.** It creates the schema/extension and then initializes TypeORM with `synchronize: true`. It is a seed/bootstrap path, not a safe production migration tool.
2. **Do not import `database/schema.sql` as the current source of truth.** It is an older PostgreSQL 16 dump using the legacy `public` layout and has not been reconciled with current `jeho_own` entities/runtime bootstraps.
3. **Do not point the running Ghaymah backend at the current Supabase project yet.** The target currently has 40 `public` tables and no `jeho_own` schema. The existing public objects must remain untouched.
4. Financial and audit records (wallet transactions, recharge, withdrawal, agency ledgers, payment webhook events and audit history) must be copied and reconciled, never treated as disposable cleanup.
5. The backend's existing TLS configuration uses `rejectUnauthorized: false` when `DB_SSL=true`. The Supabase environment must use verified TLS; this needs a reviewed configuration path rather than silently weakening certificate validation.
6. The target's prior Supabase linter findings concern existing public views/functions. Review those separately; do not blindly revoke or alter them as part of this migration.

## Required next inputs and verification

- Obtain a read-only schema-only export from the actual current Ghaymah database/schema `jeho_own`. This is the missing authoritative source.
- Complete the static review of all startup bootstraps and migration scripts against that export.
- Generate a versioned, reviewed DDL migration; apply it only to an isolated Supabase target after verifying the destination.
- Export/import data separately, preserving UUIDs and all financial/accounting history.
- Compare row counts, balances, constraints, indexes, sequences, enum values, and representative records.
- Run the backend regression suite and JEHO feature smoke tests before any connection switch.

No database objects or rows were created, changed, or deleted by this source audit.
