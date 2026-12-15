# JEHO database storage monitoring and safe maintenance

## Scope and safety

- The dashboard's database overview is read-only.
- PostgreSQL SQL metrics are not the same as the Ghaymah volume quota. SQL cannot account for the provider's loader SQLite files, container files, backups, or every volume-level artifact.
- No broad or financial-data deletion is enabled by default. Ranking-cache expiry runs only in the scheduled maintenance task and is gated by the same explicit cleanup flags, exact database allowlist, and advisory lock as the other retention jobs because snapshots are rebuildable projections.
- Read-only database-size diagnostics run on approved JEHO databases, including `jehotest`. Row deletion is disabled by default and limited to exact database names in `JEHO_DB_CLEANUP_ALLOWED_DATABASES` (default: `jeho-staging`); approving `jehotest` for diagnostics does not enable deletion there.
- The cleanup allowlist is intentionally narrow:
  - OTP rows whose expiry is older than 7 days.
  - Room-seat signal rows whose expiry is older than 1 day.
  - Exact generated daily task runtime keys older than 14 days: `task_claims`/`task_progress`, `chat_task_peers`/`chat_task_paid`/`chat_task_session`, `host_room_invite`/`host_room_invite_count`/`host_room_dwell`. The matcher requires the expected UUID segments and date suffix; permanent daily-login streaks and task configuration are excluded. One bounded pass of 2,000 rows runs during daily maintenance.
- OTP and room-seat cleanup are limited to 5 batches of 2,000 rows per run. Daily task-state cleanup is limited to 2,000 rows per pass and runs only from the scheduled maintenance task, never on a user-facing task request.
- A PostgreSQL advisory lock prevents overlapping instances.
- If an error occurs after one or more bounded batches have deleted rows, the result reports `partial` and includes the confirmed deleted counts; review logs before retrying.
- `VACUUM (ANALYZE)` is run only on a table where rows were deleted. It makes free pages reusable inside PostgreSQL; it does not promise to shrink the provider volume.
- Accounts, wallet balances, financial transactions, gifts, chat messages, notifications, rooms, moderation records, daily-login streak state, and general app settings are never cleanup targets. Only the exact generated daily-task runtime key families above are eligible within `app_settings`.
- Destructive full-database reset routes have been removed from the database-maintenance controller.

## Environment configuration

### Dashboard database-size budget

Set `JEHO_DATABASE_SIZE_BUDGET_BYTES` on the backend service to enable the dashboard's 70%, 85%, and 95% warning levels.

This is an application-level PostgreSQL database budget only. Do not describe it as the Ghaymah volume size. Leave it unset until an appropriate database budget has been chosen. Provider-volume utilization must come from Ghaymah's own telemetry or support tooling.

### Cleanup opt-in

Cleanup is disabled unless both safety flags are present. The database allowlist defaults to staging only:

```env
JEHO_DB_CLEANUP_ENABLED=true
JEHO_DB_CLEANUP_BACKUP_VERIFIED=true
# Optional; default is jeho-staging only. Add production only after backup/restore verification:
JEHO_DB_CLEANUP_ALLOWED_DATABASES=jeho-staging
```

Both flags are required. The second flag is an explicit operator attestation, not an automatic backup detector.

Before enabling them:
1. Confirm the exact `current_database()` name shown in runtime diagnostics.
2. Confirm a restorable backup/checkpoint exists and test its restore path.
3. Review the OTP/seat expiry rules and the exact generated daily-task runtime key families with the 7-day, 1-day and 14-day grace periods.
4. For staging, the default allowlist is sufficient. For production, explicitly set `JEHO_DB_CLEANUP_ALLOWED_DATABASES` to include the exact production database name; never use wildcards or broad pattern matching.
5. Set both safety flags only after the restore test, then deploy through the provider's normal process.
6. Verify logs show the exact database name, advisory lock, bounded delete counts, database-budget level, and post-cleanup result.

The allowlist does not override the two safety flags. Production remains read-only unless an operator deliberately adds its exact database name and confirms a restorable backup.

## Index support for bounded cleanup and inbox queries

The explicit command `npm run ensure:storage-indexes` adds indexes for notification inbox pagination and the `expiresAt` scans used by OTP and room-seat cleanup. It uses `CREATE INDEX CONCURRENTLY`, checks each index's validity/definition, and safely drops only a failed or mismatched index before retrying. It requires `JEHO_STORAGE_INDEXES_ENABLED=true`, `JEHO_DB_CLEANUP_BACKUP_VERIFIED=true`, and the exact database in `JEHO_DB_CLEANUP_ALLOWED_DATABASES` (default: `jeho-staging`). It is resumable and must be run outside a transaction. Do not assume TypeORM `synchronize` or the application startup bootstrap executes it automatically.

## Explicit repair for legacy duplicate ranking keys

Application startup no longer deletes ranking snapshots. If duplicate cache keys prevent the unique index from being installed, use the reviewed manual command `npm run migrate:ranking-cache-repair` from the backend directory only after:
- A restorable backup has been tested and `JEHO_DB_CLEANUP_BACKUP_VERIFIED=true` is set.
- `JEHO_RANKING_CACHE_REPAIR_ENABLED=true` is set.
- The exact current database name is included in `JEHO_DB_CLEANUP_ALLOWED_DATABASES` (default: `jeho-staging`).

The script takes a dedicated advisory lock, keeps the newest snapshot for each `(period, category, periodKey, targetId)` key, deletes at most 500 duplicate rows per batch and 10,000 per run, and stops without creating the unique index if duplicates remain. Once clean, it creates the unique index concurrently. It does not touch wallet, gift, user, chat, or other business records. Do not run it against the failed staging database until the provider has restored PostgreSQL access.

## Rebuildable ranking-cache retention

`ranking_snapshots` is a rebuildable cache, not the wallet or reward ledger. Ranking refreshes use a unique `(period, category, periodKey, targetId)` key and update rows in place to avoid repeated delete/insert churn. Expired cache snapshots are no longer pruned during a user-facing ranking request. They are handled by the scheduled database-maintenance task:
- Daily snapshots: 14 days.
- Weekly snapshots: 90 days.
- Monthly snapshots: 400 days.
- Maximum 2,000 rows per scheduled pass, protected by a dedicated PostgreSQL advisory lock.
- Runs only when both `JEHO_DB_CLEANUP_ENABLED=true` and `JEHO_DB_CLEANUP_BACKUP_VERIFIED=true` are set and the exact connected database is in `JEHO_DB_CLEANUP_ALLOWED_DATABASES` (default: `jeho-staging`).
- Runs VACUUM (ANALYZE) only after that pass actually deletes cache rows.

The `createdAt` index supports the expiry scan. With the default safety settings, this job performs no deletion. No wallet, gift, or transaction records are touched.

## Application media and data-growth review

The current entity model mostly stores media references/metadata rather than raw media bytes:
- User/profile/room/gift/drama entities keep image, cover, animation, or video URLs.
- Chat message media is stored as JSON metadata containing URLs, MIME type, dimensions, and size; message text remains in PostgreSQL.
- Notification payloads are JSON metadata and notification text remains in PostgreSQL.
- Uploads are sent to the configured Supabase Storage bucket `jeho-own-uploads`; after a successful new upload, the temporary local file is removed.
- On startup, legacy local uploads are copied to remote storage when absent, but the code deliberately retains those old local copies as a rollback safety net. That can consume the backend container's local disk; it is separate from the PostgreSQL database volume unless the provider explicitly shares storage between services. Do not delete these copies until remote objects and references are verified.

Likely database growth candidates to measure (not automatic deletion targets) include chat messages, notifications, gift-send history, wallet transactions, payment webhook events, audit/event history, ranking snapshots, and task state. Their retention periods require business approval. Never infer that a table is disposable just because it is large.

## What the dashboard reports

- `pg_database_size`: total PostgreSQL database size.
- Table/relation totals, indexes, TOAST, estimated live/dead tuples, autovacuum/analyze timestamps.
- WAL directory size and WAL generated since PostgreSQL statistics were last reset, when permissions allow.
- Current temporary files and cumulative temporary-file counters, when available.
- Best-effort database-directory inventory. Unmatched numeric files are candidates for provider review only; they are never deleted.
- A separate note that provider volume usage is unavailable from SQL-only metrics.

## Recovery of a failed staging database

If PostgreSQL cannot start because the Cumin S3 loader reports a malformed SQLite image:
- Do not run this cleanup job against the failed database; it cannot connect to PostgreSQL until recovery.
- Do not delete loader SQLite files, PGDATA, WAL, the database volume, or S3 objects manually.
- Do not run VACUUM, REINDEX, or reset operations as a disk-recovery workaround.
- Ask Ghaymah support to inspect the loader's SQLite state, bucket/checkpoint integrity, and volume usage, and to preserve the existing volume before any recovery action.
- Keep `jeho-prod` outside the incident scope.

## Validation checklist before release

- Backend TypeScript build and regression checks pass.
- Dashboard production build passes.
- Verify the overview endpoint on staging and production is read-only.
- Verify cleanup reports disabled when `JEHO_DB_CLEANUP_ENABLED` is absent.
- Verify cleanup rejects database names not present in the exact allowlist; production diagnostics remain read-only by default.
- Verify no reset/reset-preview endpoint remains.
- Do not deploy to Ghaymah until the failed staging database has been recovered and reviewed.


## Follow-up audit: media references, webhook payloads, and scheduled writers

This audit is intentionally read-only; it does not change retention or delete existing data.

### Media replacement and deletion

- `MediaCleanupService.deleteUploadUrl()` only removes a local file under the server's `/uploads` directory. It does not delete Supabase Storage objects. Remote orphan cleanup is therefore not implemented by this service.
- `replaceUpload()` is called for user avatars, profile covers, and room covers. User profile updates also delete removed album/profile-cover URLs.
- The profile and room update paths currently invoke local-file cleanup before all corresponding database saves complete. If a later save fails, the old local file may already be gone while the old URL remains in the database.
- A media URL may be referenced in more than one field (for example, an avatar and an album entry, or a room cover and an agency logo). The cleanup service does not perform a global reference check before unlinking a local file.
- Therefore, do not add automatic remote-object deletion or broaden local deletion. A safe future implementation must first move cleanup after successful persistence and verify that no supported entity/field still references the exact object. Until that reference inventory exists, orphan detection should report candidates only.

### Payment webhook and notification history

- `payment_webhook_events` has a unique provider/event ID constraint, which prevents duplicate rows for the same provider event. It also stores the event payload as JSON and currently has no retention policy.
- Keep webhook identity, processing state, and the data required for payment dispute/retry/audit workflows. Do not truncate payloads or delete processed events until provider-specific retry windows, financial audit requirements, and a durable archive/restore process are defined.
- Notifications are durable inbox/history records. Their payload and text may include wallet, agency, VIP, or administrative information. No age-based deletion is authorized by this audit.

### Scheduled payment reconciliation

- Binance wallet deposit reconciliation is scheduled every 30 seconds. A process-local guard prevents overlap within one backend process, and completed provider transaction IDs are checked before crediting.
- The process-local guard does not coordinate multiple backend replicas. Any future distributed scheduling/locking change must preserve the wallet's transaction-level idempotency and must not make Redis the source of truth for credits.
- Monitor reconciliation duration, pending-order count, provider API failures, and completed credits. Do not increase the polling frequency or persist repeated poll snapshots.

### Safe next actions

1. Add read-only diagnostics for counts and byte estimates of webhook events, notifications, chat, gift history, and wallet/payment ledgers; show the largest JSON payloads only as sizes/IDs, never secrets or raw payloads.
2. Add a read-only media reference inventory and orphan-candidate report across all known URL columns and the configured storage bucket.
3. Only after reference checks and backup/restore validation, consider a separately approved retention/archive policy for non-financial data. Financial, identity, moderation, and user-visible history remain preserved by default.
