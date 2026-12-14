-- Notification inbox queries are now paginated/count-filtered in PostgreSQL.
-- Run this file outside a transaction because CREATE INDEX CONCURRENTLY cannot
-- execute inside a transaction block. Existing notification rows are preserved.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_created_at"
  ON "jeho_own"."notifications" ("userId", "createdAt" DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_type_created_at"
  ON "jeho_own"."notifications" ("userId", "type", "createdAt" DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_unread_created_at"
  ON "jeho_own"."notifications" ("userId", "isRead", "createdAt" DESC);
