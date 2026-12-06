# JEHO deployment on Ghaymah with Supabase PostgreSQL

## Approved target architecture

- Ghaymah service: existing `jeho-own` backend/container service (NestJS API and bundled admin dashboard).
- Database: the separate Supabase project `JEHOO` (`nxptedmacsdqnehcatpi`, region `eu-west-1`), private schema `jeho_own`.
- Android app: do not change its API URL, Firebase, Redis, Zego/LiveKit, login, or storage settings in this deployment-preparation step.
- Never connect the service to the old Ghaymah PostgreSQL database for this target. Do not export, import, truncate, or delete anything from the old database.

## Verified database target

The Supabase private schema was verified with 82 application tables, 274 indexes, and 32 enum types; all 82 application tables contain zero rows. The existing `public` schema was left untouched. No user/account/wallet/gift history was transferred.

## Required Ghaymah service configuration

Keep the existing service identity and public URL. Use the reviewed JEHO image built from the approved experiment branch only after its CI completes successfully. Preserve existing non-database environment variables and secrets for integrations; do not rotate or replace Firebase, Redis, Zego/LiveKit, JWT, payments, or storage configuration as part of this database switch.

Set these database-related variables in Ghaymah's secret/environment settings:

- `NODE_ENV=production`
- `JEHO_DATABASE_TARGET=supabase`
- `DATABASE_URL`: Supabase PostgreSQL **Session Pooler** connection string (port 5432), with the actual password entered only in Ghaymah's secret manager. Direct connection may be used only if the host/network supports it.
- `DB_SSL=true`
- `DB_SSL_REJECT_UNAUTHORIZED=true`
- `DB_SYNCHRONIZE=false`
- `JEHO_OWN_PROVISION_EMPTY=false`
- `JEHO_SAFE_DB_CLEANUP=false`
- `JEHO_SAFE_DB_CLEANUP_DATABASE=postgres`
- `JEHO_ALLOW_REMOTE_SEED=false`

Do not set or rely on legacy `DB_HOST`, `DB_USERNAME`, `DB_PASSWORD`, or `DB_DATABASE` for a Supabase target. The Supabase startup path intentionally uses only the validated `DATABASE_URL` and strict TLS.

## Safe deployment sequence

1. Record the currently deployed image tag and current environment configuration in Ghaymah so rollback is possible. Never copy secrets into GitHub, tickets, or chat.
2. Confirm the reviewed image's CI is green and the PR remains unmerged until the user separately approves merge/deploy.
3. In Ghaymah, update only the existing `jeho-own` service image and database-related variables listed above. Keep the existing port 3000, health check, scaling, and integration settings unchanged unless provider validation requires a reviewed adjustment.
4. Before routing user traffic, inspect startup logs for successful TLS connection, schema selection `jeho_own`, and successful readiness checks. Fail closed if connection or schema checks fail.
5. Verify the API health endpoint and admin dashboard, then perform controlled smoke tests for auth, rooms/seats, gifts, wallets, notifications, and games using test accounts only.
6. If any check fails, restore the recorded previous image and previous environment values. Do not point the old app at the new database as a blind fallback.
7. Only after all checks pass and the user explicitly authorizes cutover may Android API routing be changed and a production APK be built.

## Explicitly disabled

- No Ghaymah database migration, export, restore, deletion, or cleanup.
- No Supabase data seeding; schema remains empty until a separately reviewed initialization decision.
- No automatic retention cleanup.
- No APK release or Android endpoint change.
- No production cutover.

## Execution limitation

This repository preparation does not itself change Ghaymah's hosted service. Applying the environment values, selecting the image, checking live logs, and rolling back require an authenticated Ghaymah dashboard session. Do not claim deployment or live connectivity until those provider-side actions and tests have actually succeeded.
