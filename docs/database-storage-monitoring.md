# JEHO database storage monitoring and safe maintenance

## Scope and safety

- The dashboard's database overview is read-only.
- PostgreSQL SQL metrics are not the same as the Ghaymah volume quota. SQL cannot account for the provider's loader SQLite files, container files, backups, or every volume-level artifact.
- No broad or financial-data deletion is enabled by default. Ranking-cache expiry is a separate automatic maintenance path because snapshots are rebuildable projections.
- Staging-only ephemeral cleanup is hard-restricted to the exact database name `jeho-staging`. OTP, room-seat signals, and daily-task state cleanup must never run on `jeho-prod`.
- The cleanup allowlist is intentionally narrow:
  - OTP rows whose expiry is older than 7 days.
  - Room-seat signal rows whose expiry is older than 1 day.
  - Exact per-user daily task progress/claim keys matching the generated UUID/date pattern, older than 14 days; one bounded pass of 2,000 rows at most every 12 hours when task writes occur.
  - Exact per-user daily task progress/claim keys (`task_progress_<UUID>_<YYYY-MM-DD>` and `task_claims_<UUID>_<YYYY-MM-DD>`) after a 14-day grace period.
- OTP and room-seat cleanup are limited to 5 batches of 2,000 rows per run. Daily task-state cleanup is limited to 2,000 rows per pass and is attempted at most every 12 hours when task writes occur.
- A PostgreSQL advisory lock prevents overlapping instances.
- If an error occurs after one or more bounded batches have deleted rows, the result reports `partial` and includes the confirmed deleted counts; review logs before retrying.
- `VACUUM (ANALYZE)` is run only on a table where rows were deleted. It makes free pages reusable inside PostgreSQL; it does not promise to shrink the provider volume.
- Accounts, wallet balances, financial transactions, gifts, chat, notifications, rooms, moderation records, and general app settings are never cleanup targets. Only the exact generated daily-task keys above are eligible within `app_settings`.
- Destructive full-database reset routes have been removed from the database-maintenance controller.

## Environment configuration

### Dashboard database-size budget

Set `JEHO_DATABASE_SIZE_BUDGET_BYTES` on the backend service to enable the dashboard's 70%, 85%, and 95% warning levels.

This is an application-level PostgreSQL database budget only. Do not describe it as the Ghaymah volume size. Leave it unset until an appropriate database budget has been chosen. Provider-volume utilization must come from Ghaymah's own telemetry or support tooling.

### Cleanup opt-in

Cleanup is disabled unless both explicit settings are present on the staging backend service:

```env
JEHO_DB_CLEANUP_ENABLED=true
JEHO_DB_CLEANUP_BACKUP_VERIFIED=true
```

Both flags are required. The second flag is an explicit operator attestation, not an automatic backup detector.

Before enabling them:
1. Confirm the service is connected to `jeho-staging` (the runtime checks `current_database()`).
2. Confirm a restorable backup/checkpoint exists and test its restore path.
3. Review the dashboard's expired OTP and room-seat candidate counts, and verify the daily-task key pattern and 14-day grace period in code review.
4. Set both variables on the staging backend only, then restart/redeploy the staging backend through the provider's normal process.
5. Verify the maintenance logs show the staging database name, advisory lock acquisition, bounded delete counts, database-budget level, and the post-cleanup result.

Do not set this variable on the production backend. Even if mistakenly set there, the code refuses to delete unless `current_database()` is exactly `jeho-staging`.

## Rebuildable ranking-cache retention

`ranking_snapshots` is a rebuildable cache, not the wallet or reward ledger. Ranking refreshes use a unique `(period, category, periodKey, targetId)` key and update rows in place to avoid repeated delete/insert churn. Old cache rows are pruned in bounded batches:
- Daily snapshots: 14 days.
- Weekly snapshots: 90 days.
- Monthly snapshots: 400 days.
- Maximum 2,000 rows per pass, at most once per process per 24 hours.
A `createdAt` index supports the expiry scan. This cache-only retention is separate from the staging-only cleanup flags; no wallet, gift, or transaction records are touched.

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
- Verify cleanup rejects every database name except `jeho-staging`.
- Verify no reset/reset-preview endpoint remains.
- Do not deploy to Ghaymah until the failed staging database has been recovered and reviewed.
