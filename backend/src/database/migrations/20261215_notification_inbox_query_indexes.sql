-- Notification inbox queries are paginated/count-filtered in PostgreSQL.
-- Expiry indexes keep bounded temporary-row cleanup from repeatedly scanning
-- all OTP and room-seat signal rows.
-- Run this file outside a transaction because CREATE INDEX CONCURRENTLY cannot
-- execute inside a transaction block. Existing application rows are preserved.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_created_at"
  ON "jeho_own"."notifications" ("userId", "createdAt" DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_type_created_at"
  ON "jeho_own"."notifications" ("userId", "type", "createdAt" DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_notifications_user_unread_created_at"
  ON "jeho_own"."notifications" ("userId", "isRead", "createdAt" DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_otp_codes_expires_at"
  ON "jeho_own"."otp_codes" ("expiresAt");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_room_seat_signals_expires_at"
  ON "jeho_own"."room_seat_signals" ("expiresAt");
