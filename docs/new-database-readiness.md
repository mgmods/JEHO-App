# JEHO new database readiness and cutover

## Current safety boundary

This checklist prepares a clean PostgreSQL database without changing the live database or provider resources.

- Keep the existing production database and its connection unchanged until the new database passes every gate below.
- Never point the live Android APK or production backend at an empty database during preparation.
- Do not copy, reset, truncate, or delete wallet balances, wallet transactions, recharge orders, withdrawal requests, gift history, payment webhook events, or user accounts as a shortcut.
- The backend forces TypeORM `synchronize: false`. A new database therefore needs a complete, ordered schema installation before the application can serve traffic.
- Ghaymah's previous staging failure was in its Cumin S3 checkpoint loader (malformed SQLite), not a JEHO PostgreSQL migration. A new PostgreSQL database does not by itself repair that provider-side checkpoint.

## Blocker: one authoritative schema installation path

The backend package currently exposes multiple manual migration scripts (`migrate:room-systems`, `migrate:professional-room-features`, `migrate:payments`, `migrate:dashboard-assets`, and `migrate:cp-system`) plus SQL files under `src/database/migrations` and additive startup bootstraps in `app.module.ts`.

Before production cutover, consolidate these into a versioned migration manifest with:
1. Explicit ordering and a migration-history table.
2. Idempotent, transactional DDL where PostgreSQL supports it.
3. Separate handling for `CREATE INDEX CONCURRENTLY` (which cannot run inside a transaction).
4. Clean-install tests against an empty PostgreSQL database.
5. Upgrade tests from a representative previous schema.
6. A second run proving every migration is safely repeatable or correctly recorded as already applied.
7. A schema diff/check proving all TypeORM entities and required indexes exist after install.

Do not rely on TypeORM synchronize to create or alter production tables.

## Financial data and database separation

The current wallet implementation changes a wallet row and writes its corresponding `wallet_transactions` record inside the same PostgreSQL transaction. Recharge completion also updates the recharge order, wallet, and financial transaction together. Gifts, tasks, games, promotions, and payment flows call into wallet/economy services.

Therefore, a database containing only the balance number is not a safe finance database. If finance is separated from operational data, the finance boundary must own at least:
- Wallet balances and currency fields.
- Immutable wallet transaction ledger.
- Recharge orders and provider transaction/idempotency references.
- Withdrawal requests and settlement state.
- Unique idempotency keys and concurrency controls for every credit/debit.
- An outbox/inbox protocol for operational events that must be reflected across databases.

A cross-database transaction is not atomic by default. Implement a dedicated wallet service/API plus transactional outbox, retryable consumers, reconciliation, and idempotent commands before routing any production balance operation to another database. Do not dual-write balances from the APK or ordinary backend modules.

## Storage-growth policies

Retention must be based on the meaning of each record, not table size alone.

- Never automatically prune wallet transactions, recharge/withdrawal history, payment evidence, or financial audit records.
- Treat chat, gifts, room games, contests, moderation and administrative audit history as business records until their retention and legal/support requirements are approved.
- Keep media binaries in object storage; PostgreSQL should store metadata and references only.
- Delete a remote media object only after a reference check proves no active record still uses it.
- Expired stories may be pruned from PostgreSQL in bounded batches, but remote object deletion needs its own reference-safe collector.
- Notifications need SQL-level pagination/count queries; do not load a user's complete history into Node.js for each page.
- Advertisement history needs a defined audit/dispute window and bounded pruning of terminal rows; never delete queued or in-flight ads.
- Ranking snapshots are rebuildable cache data. Duplicate repair must be bounded and observable; do not perform an unbounded table-wide delete during application startup.
- Provider volume usage, PostgreSQL relation size, WAL, local upload temp files, and remote object storage are separate measurements and must not be conflated.

## Required pre-cutover gates

- [ ] New empty PostgreSQL database is provisioned and reachable from a non-production backend only.
- [ ] Ordered migration manifest installs the full schema.
- [ ] All entity tables, foreign keys, unique constraints, indexes, extensions, and schema permissions are verified.
- [ ] Backend build and all regression suites pass.
- [ ] Dashboard production build passes and database diagnostics remain read-only.
- [ ] Android debug APK compiles; auth, room/audio providers, storage URLs, and existing feature configuration are unchanged.
- [ ] Wallet tests prove no duplicate credit/debit under concurrent retries and that each ledger entry matches the resulting balance.
- [ ] Gift, chat, games, tasks, recharge, withdrawal, promotion, contest and reward flows are smoke-tested against the new database.
- [ ] Backup and restore are tested before any data migration.
- [ ] If preserving users/history, a rehearsed migration compares row counts, balances, ledger totals, foreign-key orphans, and idempotency references.
- [ ] A rollback route restores the old connection without losing writes made during cutover.
- [ ] Production connection switch is a separately approved final operation.

## Current status

This document is a preparation checklist, not proof that a new database has been provisioned, migrated, populated, or connected. No production data has been changed by this work.
