-- JEHO runtime-only schema objects missing from the TypeORM entity registry.
-- Apply after 00-private-schema.sql and the generated TypeORM entity DDL.
-- All objects are scoped to jeho_own. No public-schema changes or data backfills.

-- Additive columns referenced by runtime bootstraps (normally already present
-- in the current entities; IF NOT EXISTS keeps this safe for fresh/reviewed targets).
ALTER TABLE jeho_own.cp_requests
  ADD COLUMN IF NOT EXISTS "cpPoints" bigint NULL;
ALTER TABLE jeho_own.withdraw_requests
  ADD COLUMN IF NOT EXISTS "agentId" uuid;
ALTER TABLE jeho_own.agency_members
  ADD COLUMN IF NOT EXISTS status varchar(16) NOT NULL DEFAULT 'active';
ALTER TABLE jeho_own.gift_sends
  ADD COLUMN IF NOT EXISTS "requestId" uuid;
ALTER TABLE jeho_own.rooms
  ADD COLUMN IF NOT EXISTS "publicId" varchar(6),
  ADD COLUMN IF NOT EXISTS "liveSessionStartedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "emptySince" timestamptz,
  ADD COLUMN IF NOT EXISTS "chatZoneEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "charmEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "bannerEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "micInteractEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "micRequestEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "entryEffectsEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "lowGiftEffectsEnabled" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "chatClearedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "chatAutoClearMinutes" integer NOT NULL DEFAULT 0;
ALTER TABLE jeho_own.rooms ALTER COLUMN "hostId" DROP NOT NULL;
ALTER TABLE jeho_own.room_moderators ALTER COLUMN "appointedById" DROP NOT NULL;

-- Agency runtime tables.
CREATE TABLE IF NOT EXISTS jeho_own.agency_membership_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "agencyId" uuid NOT NULL REFERENCES jeho_own.agencies(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  "joinedAt" timestamptz NOT NULL DEFAULT now(),
  "leftAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_agency_membership_periods_lookup"
  ON jeho_own.agency_membership_periods ("agencyId","userId","joinedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_agency_membership_periods_active"
  ON jeho_own.agency_membership_periods ("agencyId","userId") WHERE "leftAt" IS NULL;

CREATE TABLE IF NOT EXISTS jeho_own.agency_follows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "agencyId" uuid NOT NULL REFERENCES jeho_own.agencies(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "UQ_agency_follows_agency_user" UNIQUE ("agencyId","userId")
);
CREATE INDEX IF NOT EXISTS "IDX_agency_follows_agencyId" ON jeho_own.agency_follows ("agencyId");
CREATE INDEX IF NOT EXISTS "IDX_agency_follows_userId" ON jeho_own.agency_follows ("userId");

CREATE TABLE IF NOT EXISTS jeho_own.agency_moderation_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "agencyId" uuid NOT NULL REFERENCES jeho_own.agencies(id) ON DELETE CASCADE,
  "roomId" uuid NOT NULL REFERENCES jeho_own.rooms(id) ON DELETE CASCADE,
  "actorId" uuid REFERENCES jeho_own.users(id) ON DELETE SET NULL,
  "targetUserId" uuid REFERENCES jeho_own.users(id) ON DELETE SET NULL,
  action varchar(24) NOT NULL,
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_agency_moderation_audit_agency_created"
  ON jeho_own.agency_moderation_audit ("agencyId","createdAt" DESC);

-- CP bootstrap's three auxiliary tables and the cpPoints compatibility column.
CREATE TABLE IF NOT EXISTS jeho_own.cp_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "relationshipId" uuid NOT NULL REFERENCES jeho_own.cp_relationships(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  text varchar(500) NOT NULL DEFAULT '',
  "imageUrl" varchar(2048),
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jeho_own.cp_level_reward_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "relationshipId" uuid NOT NULL REFERENCES jeho_own.cp_relationships(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  level integer NOT NULL,
  "cosmeticCode" varchar(64) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "grantedAt" timestamptz,
  UNIQUE ("relationshipId",level,"userId","cosmeticCode")
);
CREATE TABLE IF NOT EXISTS jeho_own.cp_level_gift_reward_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "relationshipId" uuid NOT NULL REFERENCES jeho_own.cp_relationships(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  level integer NOT NULL,
  "giftId" uuid NOT NULL REFERENCES jeho_own.gifts(id) ON DELETE CASCADE,
  status varchar(16) NOT NULL DEFAULT 'pending',
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "grantedAt" timestamptz,
  UNIQUE ("relationshipId",level,"userId","giftId")
);
CREATE INDEX IF NOT EXISTS idx_cp_memories_relationship_created
  ON jeho_own.cp_memories ("relationshipId","createdAt" DESC);

-- Preserve the runtime CP invariants. The entity-only DDL does not express all
-- checks enforced by the additive CP bootstrap.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_relationships'::regclass AND conname='chk_cp_relationship_type_unified') THEN
    ALTER TABLE jeho_own.cp_relationships ADD CONSTRAINT chk_cp_relationship_type_unified
      CHECK (type IN ('relationship','friendship','brotherhood','love','engagement','marriage'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_relationships'::regclass AND conname='chk_cp_relationship_status') THEN
    ALTER TABLE jeho_own.cp_relationships ADD CONSTRAINT chk_cp_relationship_status CHECK (status IN ('active','ended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_relationships'::regclass AND conname='chk_cp_relationship_points') THEN
    ALTER TABLE jeho_own.cp_relationships ADD CONSTRAINT chk_cp_relationship_points CHECK (points >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_relationships'::regclass AND conname='chk_cp_relationship_level') THEN
    ALTER TABLE jeho_own.cp_relationships ADD CONSTRAINT chk_cp_relationship_level CHECK (level >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_relationships'::regclass AND conname='chk_cp_relationship_distinct_users') THEN
    ALTER TABLE jeho_own.cp_relationships ADD CONSTRAINT chk_cp_relationship_distinct_users CHECK ("userAId" <> "userBId");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_requests'::regclass AND conname='chk_cp_request_type_unified') THEN
    ALTER TABLE jeho_own.cp_requests ADD CONSTRAINT chk_cp_request_type_unified
      CHECK (type IN ('friendship','brotherhood','love','engagement','marriage'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_requests'::regclass AND conname='chk_cp_request_status') THEN
    ALTER TABLE jeho_own.cp_requests ADD CONSTRAINT chk_cp_request_status CHECK (status IN ('pending','accepted','rejected','expired','cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_requests'::regclass AND conname='chk_cp_request_distinct_users') THEN
    ALTER TABLE jeho_own.cp_requests ADD CONSTRAINT chk_cp_request_distinct_users CHECK ("fromUserId" <> "toUserId");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.cp_point_events'::regclass AND conname='chk_cp_point_events_nonnegative') THEN
    ALTER TABLE jeho_own.cp_point_events ADD CONSTRAINT chk_cp_point_events_nonnegative CHECK (points >= 0);
  END IF;
END $$;

-- Runtime indexes not represented by TypeORM decorators.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_users_public_id" ON jeho_own.users ("publicId");
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_rooms_publicId" ON jeho_own.rooms ("publicId") WHERE "publicId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_agencies_publicId" ON jeho_own.agencies ("publicId") WHERE "publicId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IDX_gifts_brandAgencyId" ON jeho_own.gifts ("brandAgencyId") WHERE "brandAgencyId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_withdraw_requests_agent" ON jeho_own.withdraw_requests ("agentId");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_gift_sends_request_receiver"
  ON jeho_own.gift_sends ("requestId","receiverId") WHERE "requestId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_room_ads_idempotency"
  ON jeho_own.room_advertisements ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IDX_user_badges_user_expiry"
  ON jeho_own.user_badges ("userId","expiresAt");

-- Persistent moments feature (not represented by TypeORM entities).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
             WHERE n.nspname='jeho_own' AND t.typtype='e' AND t.typname='reports_targettype_enum') THEN
    ALTER TYPE jeho_own.reports_targettype_enum ADD VALUE IF NOT EXISTS 'moment';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS jeho_own.moments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  body varchar(2000) NOT NULL DEFAULT '',
  "imageUrl" varchar(1024),
  visibility varchar(16) NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public','followers','friends','private')),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CHECK (length(trim(body)) > 0 OR "imageUrl" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "IDX_moments_created" ON jeho_own.moments ("createdAt" DESC);
CREATE INDEX IF NOT EXISTS "IDX_moments_user_created" ON jeho_own.moments ("userId","createdAt" DESC);

CREATE TABLE IF NOT EXISTS jeho_own.moment_likes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "momentId" uuid NOT NULL REFERENCES jeho_own.moments(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "UQ_moment_likes_moment_user" UNIQUE ("momentId","userId")
);
CREATE TABLE IF NOT EXISTS jeho_own.moment_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "momentId" uuid NOT NULL REFERENCES jeho_own.moments(id) ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES jeho_own.users(id) ON DELETE CASCADE,
  body varchar(1000) NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "parentCommentId" uuid
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='jeho_own.moment_comments'::regclass AND conname='FK_moment_comments_parent') THEN
    ALTER TABLE jeho_own.moment_comments ADD CONSTRAINT "FK_moment_comments_parent"
      FOREIGN KEY ("parentCommentId") REFERENCES jeho_own.moment_comments(id) ON DELETE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "IDX_moment_comments_parent" ON jeho_own.moment_comments ("parentCommentId");
CREATE INDEX IF NOT EXISTS "IDX_moment_comments_moment_created" ON jeho_own.moment_comments ("momentId","createdAt" ASC);

-- Active Fruit Wheel tables from the maintained migration (no retired game tables).
CREATE TABLE IF NOT EXISTS jeho_own.fruit_wheel_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "roomId" uuid NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'betting',
  "bettingEndsAt" timestamptz NOT NULL,
  "resultSector" varchar(16),
  "resultIndex" integer,
  "totalBets" bigint NOT NULL DEFAULT 0,
  "totalPayout" bigint NOT NULL DEFAULT 0,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fruit_wheel_rounds_room ON jeho_own.fruit_wheel_rounds ("roomId");

CREATE TABLE IF NOT EXISTS jeho_own.fruit_wheel_bets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "roundId" uuid NOT NULL,
  "roomId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  sector varchar(16) NOT NULL,
  amount bigint NOT NULL DEFAULT 0,
  payout bigint NOT NULL DEFAULT 0,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_fruit_wheel_bet_round_user_sector UNIQUE ("roundId","userId",sector)
);
CREATE INDEX IF NOT EXISTS idx_fruit_wheel_bets_round ON jeho_own.fruit_wheel_bets ("roundId");
CREATE INDEX IF NOT EXISTS idx_fruit_wheel_bets_room ON jeho_own.fruit_wheel_bets ("roomId");
CREATE INDEX IF NOT EXISTS idx_fruit_wheel_bets_user ON jeho_own.fruit_wheel_bets ("userId");

INSERT INTO jeho_own.app_settings (id,key,value,"createdAt","updatedAt")
SELECT gen_random_uuid(), v.key, v.value, now(), now()
FROM (VALUES
  ('games.fruit_wheel.enabled','true'),
  ('games.fruit_wheel.bet_seconds','20'),
  ('games.fruit_wheel.min_bet','100'),
  ('games.fruit_wheel.max_bet','100000')
) AS v(key,value)
WHERE NOT EXISTS (SELECT 1 FROM jeho_own.app_settings a WHERE a.key=v.key);

-- Do not run legacy backfills, public-schema fallback migrations, or catalog
-- updates here. Those are data/application operations and are reviewed separately.
