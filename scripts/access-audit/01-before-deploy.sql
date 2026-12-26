-- ===========================================================================
-- Access model — BEFORE snapshot.  Run this in the Supabase SQL Editor
-- IMMEDIATELY BEFORE deploying the phase 1-2 release.
--
-- Read-only against every application table. It writes only into its own
-- access_audit schema, which 03-cleanup.sql removes.
-- Safe to re-run: it rebuilds its own tables each time.
-- ===========================================================================

CREATE SCHEMA IF NOT EXISTS access_audit;

-- 1. Who can reach what, by the rank rule the live code uses right now.
DROP TABLE IF EXISTS access_audit.snapshot_access;
CREATE TABLE access_audit.snapshot_access AS
WITH held AS (
  SELECT ur.user_id, ur.role_id
  FROM user_roles ur
  WHERE ur.deleted_at IS NULL
    AND (ur.expires_at IS NULL OR ur.expires_at > now())
),
user_rank AS (
  SELECT h.user_id, MAX(r.rank) AS max_rank
  FROM held h
  JOIN roles r ON r.id = h.role_id AND r.deleted_at IS NULL
  GROUP BY h.user_id
)
SELECT u.user_id, 'course'::text AS kind, c.id AS target_id
  FROM user_rank u JOIN courses  c  ON c.min_role_rank  <= u.max_rank AND c.deleted_at  IS NULL
UNION ALL
SELECT u.user_id, 'section', s.id
  FROM user_rank u JOIN sections s  ON s.min_role_rank  <= u.max_rank AND s.deleted_at  IS NULL
UNION ALL
SELECT u.user_id, 'channel_read', ch.id
  FROM user_rank u JOIN channels ch ON ch.min_role_rank <= u.max_rank AND ch.deleted_at IS NULL
UNION ALL
SELECT u.user_id, 'channel_write', ch.id
  FROM user_rank u JOIN channels ch ON ch.min_write_role_rank <= u.max_rank AND ch.deleted_at IS NULL;

-- 2. Exact row count of every table that exists right now, so the deploy can
--    be proved not to have added, changed or lost a single row.
DROP TABLE IF EXISTS access_audit.snapshot_counts;
CREATE TABLE access_audit.snapshot_counts (table_name text PRIMARY KEY, row_count bigint);

DO $$
DECLARE t record; n bigint;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t.tablename) INTO n;
    INSERT INTO access_audit.snapshot_counts VALUES (t.tablename, n);
  END LOOP;
END $$;

-- 3. What you just captured. Keep this output; 02 compares against it.
SELECT 'access grants' AS captured, count(*)::text AS value FROM access_audit.snapshot_access
UNION ALL SELECT 'distinct users', count(DISTINCT user_id)::text FROM access_audit.snapshot_access
UNION ALL SELECT 'tables counted', count(*)::text FROM access_audit.snapshot_counts
UNION ALL SELECT 'user_roles rows',
  (SELECT row_count::text FROM access_audit.snapshot_counts WHERE table_name = 'user_roles')
UNION ALL SELECT 'taken at', now()::text;
