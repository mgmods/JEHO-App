-- JEHO isolated Supabase schema bootstrap.
-- Safe to re-run. Does not touch public/auth/storage or create application tables.
DO $extension_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
    WHERE e.extname='uuid-ossp' AND n.nspname='extensions'
  ) THEN
    RAISE EXCEPTION 'JEHO provisioning requires uuid-ossp to be installed in schema extensions';
  END IF;
END $extension_check$;

DO $$
DECLARE
  v_owner text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'jeho_own') THEN
    EXECUTE 'CREATE SCHEMA jeho_own AUTHORIZATION postgres';
  END IF;

  SELECT pg_get_userbyid(nspowner)
    INTO v_owner
    FROM pg_namespace
   WHERE nspname = 'jeho_own';

  IF v_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'Refusing to use jeho_own: expected owner postgres, found %', v_owner;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA jeho_own FROM PUBLIC;
REVOKE ALL ON SCHEMA jeho_own FROM anon, authenticated, service_role;
GRANT USAGE, CREATE ON SCHEMA jeho_own TO postgres;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA jeho_own
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA jeho_own
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA jeho_own
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON SCHEMA jeho_own IS
  'Private JEHO application schema; not exposed through Supabase Data API.';
