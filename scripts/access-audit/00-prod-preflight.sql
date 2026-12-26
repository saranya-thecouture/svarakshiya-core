-- =============================================================================
-- 00 — PRODUCTION PRE-FLIGHT (read-only)
--
-- Run this in the PRODUCTION Supabase SQL Editor BEFORE deploying, and read the
-- result before you trigger anything.
--
-- Production has not been deployed since 24 Dec, so this release carries the
-- module drip-unlock and course access-expiry rules (#24) for the first time.
-- Neither was ever enforced before, so content that is open to a learner today
-- can close the moment the new build starts serving.
--
-- Both are measured from the learner's "anchor": the EARLIEST still-valid role
-- grant that qualifies them for the course, falling back to their signup date.
-- For someone who has held their tier for a long time, that anchor is far in the
-- past — so a course with an expiry window can lock them out immediately.
--
-- Writes nothing. Creates nothing. Safe to run at any time.
-- =============================================================================

-- 1. Courses with an expiry window (metadata.accessDurationDays), and how many live learners are ALREADY past it.
--    learners_locked_out_today > 0 means those people lose the course on deploy.
WITH anchors AS (
  SELECT
    e.course_id,
    e.user_id,
    COALESCE(
      (
        SELECT min(ur.created_at)
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE ur.user_id = e.user_id
          AND ur.deleted_at IS NULL
          AND (ur.expires_at IS NULL OR ur.expires_at > now())
          AND r.rank >= c.min_role_rank
      ),
      u.created_at
    ) AS anchor
  FROM enrollments e
  JOIN courses c ON c.id = e.course_id
  JOIN users u ON u.id = e.user_id
  WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL
)
SELECT
  '1. course access expiry' AS check,
  c.slug,
  (c.metadata->>'accessDurationDays')::int AS expiry_days,
  count(*) AS enrolled_learners,
  count(*) FILTER (
    WHERE a.anchor + ((c.metadata->>'accessDurationDays')::int || ' days')::interval <= now()
  ) AS learners_locked_out_today
FROM courses c
JOIN anchors a ON a.course_id = c.id
WHERE c.deleted_at IS NULL
  AND COALESCE((c.metadata->>'accessDurationDays')::int, 0) > 0
GROUP BY c.slug, (c.metadata->>'accessDurationDays')::int
ORDER BY learners_locked_out_today DESC, c.slug;

-- 2. Modules with a drip delay, and how many live learners would still see them
--    locked. Expected for a genuine drip course; a surprise anywhere else.
WITH anchors AS (
  SELECT
    e.course_id,
    e.user_id,
    COALESCE(
      (
        SELECT min(ur.created_at)
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE ur.user_id = e.user_id
          AND ur.deleted_at IS NULL
          AND (ur.expires_at IS NULL OR ur.expires_at > now())
          AND r.rank >= c.min_role_rank
      ),
      u.created_at
    ) AS anchor
  FROM enrollments e
  JOIN courses c ON c.id = e.course_id
  JOIN users u ON u.id = e.user_id
  WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL
)
SELECT
  '2. module drip delay' AS check,
  c.slug,
  m.title AS module_title,
  m.unlock_after_days,
  count(a.user_id) AS enrolled_learners,
  count(a.user_id) FILTER (
    WHERE a.anchor + (m.unlock_after_days || ' days')::interval > now()
  ) AS still_locked_today
FROM modules m
JOIN courses c ON c.id = m.course_id AND c.deleted_at IS NULL
LEFT JOIN anchors a ON a.course_id = c.id
WHERE m.deleted_at IS NULL
  AND m.unlock_after_days > 0
GROUP BY c.slug, m.title, m.unlock_after_days
ORDER BY c.slug, m.unlock_after_days;

-- 3. Scale of what the access-model backfill will write here. Staging reported
--    zero because it was already done; production has never run it, so these
--    are the rows it will create.
SELECT
  '3. backfill will write' AS check,
  (SELECT count(*) FROM courses WHERE deleted_at IS NULL) AS courses,
  (SELECT count(*) FROM sections WHERE deleted_at IS NULL) AS sections,
  (SELECT count(*) FROM channels WHERE deleted_at IS NULL) AS channels,
  (SELECT count(*) FROM roles WHERE deleted_at IS NULL) AS roles,
  (SELECT count(*) FROM user_roles WHERE deleted_at IS NULL) AS user_roles_must_not_change;

-- 4. Roles the backfill has to classify. Anything that is not a known staff or
--    tier slug is left as a tier with no tag and lands in the join tables as if
--    it were purchasable, so check this list before deploying.
SELECT
  '4. roles to classify' AS check,
  slug,
  rank,
  CASE
    WHEN slug IN ('admin', 'support', 'moderator') THEN 'staff'
    WHEN slug IN ('default', 'bronze', 'silver', 'gold', 'platinum', 'diamond') THEN 'tier'
    ELSE '!! UNKNOWN — tell Claude before deploying'
  END AS will_be_classified_as
FROM roles
WHERE deleted_at IS NULL
ORDER BY rank DESC;
