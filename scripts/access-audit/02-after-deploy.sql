-- ===========================================================================
-- Access model — AFTER check.  Run this in the Supabase SQL Editor AFTER the
-- phase 1-2 deploy has finished. Needs 01-before-deploy.sql to have been run
-- on the same database beforehand.
--
-- Read-only against every application table; it writes only inside its own
-- access_audit schema. Every row must read PASS, except the two INFO rows.
-- ===========================================================================

-- Refresh the current row counts so check 7 can be a real comparison.
DO $$
DECLARE t record; n bigint;
BEGIN
  CREATE TABLE IF NOT EXISTS access_audit.counts_after (table_name text PRIMARY KEY, row_count bigint);
  DELETE FROM access_audit.counts_after;
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t.tablename) INTO n;
    INSERT INTO access_audit.counts_after VALUES (t.tablename, n);
  END LOOP;
END $$;

WITH held AS (
  SELECT ur.user_id, ur.role_id
  FROM user_roles ur
  WHERE ur.deleted_at IS NULL
    AND ur.revoked_at IS NULL
    AND (ur.expires_at IS NULL OR ur.expires_at > now())
),
staff AS (
  SELECT DISTINCT h.user_id
  FROM held h
  JOIN roles r ON r.id = h.role_id AND r.kind = 'staff' AND r.deleted_at IS NULL
),
after_access AS (
  SELECT DISTINCT h.user_id, 'course'::text AS kind, cr.course_id AS target_id
    FROM held h JOIN course_roles  cr ON cr.role_id = h.role_id AND cr.deleted_at IS NULL
  UNION
  SELECT DISTINCT h.user_id, 'section', sr.section_id
    FROM held h JOIN section_roles sr ON sr.role_id = h.role_id AND sr.deleted_at IS NULL
  UNION
  SELECT DISTINCT h.user_id, 'channel_read', chr.channel_id
    FROM held h JOIN channel_roles chr ON chr.role_id = h.role_id
     AND chr.access = 'read'  AND chr.deleted_at IS NULL
  UNION
  SELECT DISTINCT h.user_id, 'channel_write', chr.channel_id
    FROM held h JOIN channel_roles chr ON chr.role_id = h.role_id
     AND chr.access = 'write' AND chr.deleted_at IS NULL
),
before_access AS (SELECT DISTINCT user_id, kind, target_id FROM access_audit.snapshot_access),
lost   AS (SELECT * FROM before_access EXCEPT SELECT * FROM after_access),
gained AS (SELECT * FROM after_access  EXCEPT SELECT * FROM before_access)

-- 1. THE critical one: the backfill must not have written a user_roles row.
SELECT 1 AS n, 'user_roles unchanged' AS check,
  CASE WHEN (SELECT count(*) FROM user_roles)
          = (SELECT row_count FROM access_audit.snapshot_counts WHERE table_name = 'user_roles')
       THEN 'PASS' ELSE 'FAIL' END AS result,
  format('before %s, now %s',
    (SELECT row_count FROM access_audit.snapshot_counts WHERE table_name = 'user_roles'),
    (SELECT count(*) FROM user_roles)) AS detail

-- 2. Nobody outside staff may gain or lose anything.
UNION ALL SELECT 2, 'non-staff access identical',
  CASE WHEN (SELECT count(*) FROM lost   WHERE user_id NOT IN (SELECT user_id FROM staff)) = 0
        AND (SELECT count(*) FROM gained WHERE user_id NOT IN (SELECT user_id FROM staff)) = 0
       THEN 'PASS' ELSE 'FAIL' END,
  format('%s lost, %s gained',
    (SELECT count(*) FROM lost   WHERE user_id NOT IN (SELECT user_id FROM staff)),
    (SELECT count(*) FROM gained WHERE user_id NOT IN (SELECT user_id FROM staff)))

-- 3. Nobody at all may GAIN anything, staff included.
UNION ALL SELECT 3, 'nobody gained access',
  CASE WHEN (SELECT count(*) FROM gained) = 0 THEN 'PASS' ELSE 'FAIL' END,
  format('%s gained', (SELECT count(*) FROM gained))

-- 4. Every course must have at least one role that opens it.
UNION ALL SELECT 4, 'every course has an opener',
  CASE WHEN (SELECT count(*) FROM courses c WHERE c.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM course_roles cr
                             WHERE cr.course_id = c.id AND cr.deleted_at IS NULL)) = 0
       THEN 'PASS' ELSE 'FAIL' END,
  format('%s course(s) with none', (SELECT count(*) FROM courses c WHERE c.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM course_roles cr WHERE cr.course_id = c.id AND cr.deleted_at IS NULL)))

-- 5. Same for community, read side.
UNION ALL SELECT 5, 'every channel has a reader role',
  CASE WHEN (SELECT count(*) FROM channels ch WHERE ch.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM channel_roles cr WHERE cr.channel_id = ch.id
                             AND cr.access = 'read' AND cr.deleted_at IS NULL)) = 0
       THEN 'PASS' ELSE 'FAIL' END,
  format('%s channel(s) with none', (SELECT count(*) FROM channels ch WHERE ch.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM channel_roles cr WHERE cr.channel_id = ch.id
                    AND cr.access = 'read' AND cr.deleted_at IS NULL)))

-- 6. No role left unclassified: a tier role with no tag is one the backfill did
--    not recognise, and it is sitting in the join tables as if purchasable.
UNION ALL SELECT 6, 'every role classified',
  CASE WHEN (SELECT count(*) FROM roles WHERE deleted_at IS NULL
             AND kind = 'tier' AND tag IS NULL) = 0 THEN 'PASS' ELSE 'FAIL' END,
  COALESCE((SELECT string_agg(slug, ', ') FROM roles WHERE deleted_at IS NULL
            AND kind = 'tier' AND tag IS NULL), 'all classified')

-- 7. No pre-existing table gained or lost rows.
UNION ALL SELECT 7, 'pre-existing tables unchanged',
  CASE WHEN (SELECT count(*) FROM access_audit.snapshot_counts b
             JOIN access_audit.counts_after a USING (table_name)
             WHERE a.row_count <> b.row_count) = 0 THEN 'PASS' ELSE 'FAIL' END,
  COALESCE((SELECT string_agg(format('%s %s->%s', table_name, b.row_count, a.row_count), ', ')
            FROM access_audit.snapshot_counts b
            JOIN access_audit.counts_after a USING (table_name)
            WHERE a.row_count <> b.row_count),
           format('all %s tables identical; %s new table(s) from the migration',
             (SELECT count(*) FROM access_audit.snapshot_counts),
             (SELECT count(*) FROM access_audit.counts_after a
              WHERE NOT EXISTS (SELECT 1 FROM access_audit.snapshot_counts b
                                WHERE b.table_name = a.table_name))))

-- 8. INFO: staff lose join-table access by design; phase 3 covers them.
UNION ALL SELECT 8, 'INFO staff needing the bypass', 'INFO',
  format('%s staff user(s), %s grant(s) to restore by permission in phase 3',
    (SELECT count(*) FROM staff),
    (SELECT count(*) FROM lost WHERE user_id IN (SELECT user_id FROM staff)))

-- 9. INFO: what the backfill built.
UNION ALL SELECT 9, 'INFO join tables built', 'INFO',
  format('%s course_roles, %s section_roles, %s channel_roles',
    (SELECT count(*) FROM course_roles  WHERE deleted_at IS NULL),
    (SELECT count(*) FROM section_roles WHERE deleted_at IS NULL),
    (SELECT count(*) FROM channel_roles WHERE deleted_at IS NULL))
ORDER BY n;
