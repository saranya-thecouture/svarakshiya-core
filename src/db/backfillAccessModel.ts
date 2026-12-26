/**
 * Access model backfill — ACCESS_MODEL_PLAN.md phases 1b and 2.
 *
 * Turns the rank ladder into explicit role grants, WITHOUT touching a single
 * user_roles row: every live user keeps their access through the tier roles they
 * already hold. This is a metadata-only migration.
 *
 * Run it in every environment (local, preview, production) from the same script
 * so none of them can drift:
 *
 *   bun run db:backfill:access-model
 *
 * Safe to run repeatedly — every step is idempotent and reports what it changed.
 * Verify the result with `bun run db:verify:access-parity`, which must report
 * zero differences before any code starts reading the new tables.
 */
import { sql } from 'drizzle-orm';
import { db, pool } from './seedDb.js';

const STAFF_ROLE_SLUGS = ['admin', 'support', 'moderator'];
const TIER_ROLE_SLUGS = ['default', 'bronze', 'silver', 'gold', 'platinum', 'diamond'];

function logStep(n: string, title: string): void {
  console.log(`\n[${n}] ${title}`);
}

/** Phase 1b — classify the roles that already exist. */
async function classifyRoles(): Promise<void> {
  logStep('1b', 'Classifying existing roles');

  const staff = await db.execute(sql`
    UPDATE roles SET kind = 'staff', tag = NULL, updated_at = now()
    WHERE slug IN (${sql.join(
      STAFF_ROLE_SLUGS.map((s) => sql`${s}`),
      sql`, `,
    )})
      AND deleted_at IS NULL
      AND kind IS DISTINCT FROM 'staff'
  `);

  const tier = await db.execute(sql`
    UPDATE roles SET kind = 'tier', tag = slug, updated_at = now()
    WHERE slug IN (${sql.join(
      TIER_ROLE_SLUGS.map((s) => sql`${s}`),
      sql`, `,
    )})
      AND deleted_at IS NULL
      AND (kind IS DISTINCT FROM 'tier' OR tag IS DISTINCT FROM slug)
  `);

  console.log(`  staff roles updated: ${staff.rowCount ?? 0}`);
  console.log(`  tier  roles updated: ${tier.rowCount ?? 0}`);

  const unclassified = await db.execute(sql`
    SELECT slug, rank FROM roles
    WHERE deleted_at IS NULL
      AND slug NOT IN (${sql.join(
        [...STAFF_ROLE_SLUGS, ...TIER_ROLE_SLUGS].map((s) => sql`${s}`),
        sql`, `,
      )})
      AND kind = 'tier'
      AND tag IS NULL
  `);
  for (const row of unclassified.rows as { slug: string; rank: number }[]) {
    console.warn(
      `  ! role "${row.slug}" (rank ${row.rank}) is not a known staff or tier role — ` +
        `left as kind='tier' with no tag. Classify it by hand if that is wrong.`,
    );
  }
}

/**
 * Phase 2 — mirror today's rank maths into the role join tables.
 *
 * Staff roles are excluded on purpose: copying "admin out-ranks everything" into
 * every course would make staff access an accident of a number all over again.
 * They get an explicit permission bypass in the read path instead.
 */
async function backfillCourseRoles(): Promise<void> {
  logStep('2a', 'course_roles from courses.min_role_rank');
  const res = await db.execute(sql`
    INSERT INTO course_roles (course_id, role_id)
    SELECT c.id, r.id
    FROM courses c
    JOIN roles r
      ON r.rank >= c.min_role_rank
     AND r.kind <> 'staff'
     AND r.deleted_at IS NULL
    WHERE c.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM course_roles cr
        WHERE cr.course_id = c.id AND cr.role_id = r.id AND cr.deleted_at IS NULL
      )
  `);
  console.log(`  rows inserted: ${res.rowCount ?? 0}`);
}

async function backfillSectionRoles(): Promise<void> {
  logStep('2b', 'section_roles from sections.min_role_rank');
  const res = await db.execute(sql`
    INSERT INTO section_roles (section_id, role_id)
    SELECT s.id, r.id
    FROM sections s
    JOIN roles r
      ON r.rank >= s.min_role_rank
     AND r.kind <> 'staff'
     AND r.deleted_at IS NULL
    WHERE s.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM section_roles sr
        WHERE sr.section_id = s.id AND sr.role_id = r.id AND sr.deleted_at IS NULL
      )
  `);
  console.log(`  rows inserted: ${res.rowCount ?? 0}`);
}

async function backfillChannelRoles(): Promise<void> {
  logStep('2c', 'channel_roles from channels.min_role_rank / min_write_role_rank');

  const read = await db.execute(sql`
    INSERT INTO channel_roles (channel_id, role_id, access)
    SELECT ch.id, r.id, 'read'
    FROM channels ch
    JOIN roles r
      ON r.rank >= ch.min_role_rank
     AND r.kind <> 'staff'
     AND r.deleted_at IS NULL
    WHERE ch.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM channel_roles cr
        WHERE cr.channel_id = ch.id AND cr.role_id = r.id
          AND cr.access = 'read' AND cr.deleted_at IS NULL
      )
  `);

  const write = await db.execute(sql`
    INSERT INTO channel_roles (channel_id, role_id, access)
    SELECT ch.id, r.id, 'write'
    FROM channels ch
    JOIN roles r
      ON r.rank >= ch.min_write_role_rank
     AND r.kind <> 'staff'
     AND r.deleted_at IS NULL
    WHERE ch.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM channel_roles cr
        WHERE cr.channel_id = ch.id AND cr.role_id = r.id
          AND cr.access = 'write' AND cr.deleted_at IS NULL
      )
  `);

  console.log(`  read rows inserted:  ${read.rowCount ?? 0}`);
  console.log(`  write rows inserted: ${write.rowCount ?? 0}`);
}

/**
 * Phase 5 (brought forward, harmless) — the cosmetic tier tag.
 * Highest-ranked tagged role a user actually holds. Display only.
 */
async function recomputeTierTags(): Promise<void> {
  logStep('2d', 'user_profiles.tier_tag (display only)');
  const res = await db.execute(sql`
    UPDATE user_profiles up
    SET tier_tag = best.tag, updated_at = now()
    FROM (
      SELECT DISTINCT ON (ur.user_id) ur.user_id, r.tag
      FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
      WHERE ur.deleted_at IS NULL
        AND ur.revoked_at IS NULL
        AND (ur.expires_at IS NULL OR ur.expires_at > now())
        AND r.tag IS NOT NULL
      ORDER BY ur.user_id, r.rank DESC
    ) AS best
    WHERE up.user_id = best.user_id
      AND up.tier_tag IS DISTINCT FROM best.tag
  `);
  console.log(`  profiles updated: ${res.rowCount ?? 0}`);
}

async function summarise(): Promise<void> {
  const counts = await db.execute(sql`
    SELECT 'course_roles'  AS table_name, count(*) AS rows FROM course_roles  WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'section_roles', count(*) FROM section_roles WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'channel_roles', count(*) FROM channel_roles WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'roles (staff)', count(*) FROM roles WHERE kind = 'staff'  AND deleted_at IS NULL
    UNION ALL
    SELECT 'roles (tier)',  count(*) FROM roles WHERE kind = 'tier'   AND deleted_at IS NULL
    UNION ALL
    SELECT 'roles (course)',count(*) FROM roles WHERE kind = 'course' AND deleted_at IS NULL
  `);
  console.log('\nResulting state:');
  for (const row of counts.rows as { table_name: string; rows: string }[]) {
    console.log(`  ${row.table_name.padEnd(16)} ${row.rows}`);
  }
}

async function backfillAccessModel(): Promise<void> {
  console.log('Access model backfill — metadata only, no user_roles rows are written.');
  await classifyRoles();
  await backfillCourseRoles();
  await backfillSectionRoles();
  await backfillChannelRoles();
  await recomputeTierTags();
  await summarise();
  console.log('\nbackfillAccessModel completed. Now run: bun run db:verify:access-parity');
}

backfillAccessModel()
  .catch((error) => {
    console.error('backfillAccessModel failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
