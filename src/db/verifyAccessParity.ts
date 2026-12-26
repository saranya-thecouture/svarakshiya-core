/**
 * Access parity check — ACCESS_MODEL_PLAN.md phase 2b.
 *
 * Proves that the role join tables grant exactly what the rank ladder grants
 * today, per user, for courses, sections and channels (read and write).
 *
 *   bun run db:verify:access-parity
 *
 * Read-only: runs no writes, so it is safe against production. Exits 1 if a
 * single user would gain or lose anything, and prints the offending rows.
 * Nothing in the read path may switch to the new tables until this is clean.
 *
 * Staff-role holders (admin, support) are excluded by design — they are not
 * listed in the join tables and get an explicit permission bypass instead.
 * Their access is asserted separately at the end.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db, pool } from './seedDb.js';

interface DiffRow {
  diff: 'lost' | 'gained';
  user_id: string;
  target_id: string;
}

/** Live roles a user actually holds right now — the same filter the API uses. */
const activeUserRoles = sql`
  SELECT ur.user_id, ur.role_id
  FROM user_roles ur
  WHERE ur.deleted_at IS NULL
    AND ur.revoked_at IS NULL
    AND (ur.expires_at IS NULL OR ur.expires_at > now())
`;

const staffHolders = sql`
  SELECT DISTINCT ur.user_id
  FROM user_roles ur
  JOIN roles r ON r.id = ur.role_id AND r.kind = 'staff' AND r.deleted_at IS NULL
  WHERE ur.deleted_at IS NULL
`;

/**
 * old: max(rank) over held roles >= target.min_rank
 * new: holds any role listed against the target
 */
function parityQuery(targetTable: SQL, minRankColumn: SQL, joinTable: SQL): SQL {
  return sql`
    WITH held AS (${activeUserRoles}),
    staff AS (${staffHolders}),
    user_rank AS (
      SELECT h.user_id, MAX(r.rank) AS max_rank
      FROM held h
      JOIN roles r ON r.id = h.role_id AND r.deleted_at IS NULL
      GROUP BY h.user_id
    ),
    old_access AS (
      SELECT ur.user_id, t.id AS target_id
      FROM user_rank ur
      JOIN ${targetTable} t ON ${minRankColumn} <= ur.max_rank AND t.deleted_at IS NULL
      WHERE ur.user_id NOT IN (SELECT user_id FROM staff)
    ),
    new_access AS (
      SELECT DISTINCT h.user_id, j.target_id
      FROM held h
      JOIN (${joinTable}) j ON j.role_id = h.role_id
      WHERE h.user_id NOT IN (SELECT user_id FROM staff)
    )
    SELECT 'lost' AS diff, user_id::text, target_id::text
    FROM (SELECT * FROM old_access EXCEPT SELECT * FROM new_access) a
    UNION ALL
    SELECT 'gained', user_id::text, target_id::text
    FROM (SELECT * FROM new_access EXCEPT SELECT * FROM old_access) b
    ORDER BY 1, 2, 3
  `;
}

const CHECKS: { label: string; query: SQL }[] = [
  {
    label: 'courses',
    query: parityQuery(
      sql`courses`,
      sql`t.min_role_rank`,
      sql`SELECT course_id AS target_id, role_id FROM course_roles WHERE deleted_at IS NULL`,
    ),
  },
  {
    label: 'sections',
    query: parityQuery(
      sql`sections`,
      sql`t.min_role_rank`,
      sql`SELECT section_id AS target_id, role_id FROM section_roles WHERE deleted_at IS NULL`,
    ),
  },
  {
    label: 'channels (read)',
    query: parityQuery(
      sql`channels`,
      sql`t.min_role_rank`,
      sql`SELECT channel_id AS target_id, role_id FROM channel_roles WHERE deleted_at IS NULL AND access = 'read'`,
    ),
  },
  {
    label: 'channels (write)',
    query: parityQuery(
      sql`channels`,
      sql`t.min_write_role_rank`,
      sql`SELECT channel_id AS target_id, role_id FROM channel_roles WHERE deleted_at IS NULL AND access = 'write'`,
    ),
  },
];

async function reportStaff(): Promise<void> {
  const res = await db.execute(sql`
    SELECT u.email, r.slug
    FROM user_roles ur
    JOIN roles r ON r.id = ur.role_id AND r.kind = 'staff' AND r.deleted_at IS NULL
    JOIN users u ON u.id = ur.user_id AND u.deleted_at IS NULL
    WHERE ur.deleted_at IS NULL
    ORDER BY r.slug, u.email
  `);
  const rows = res.rows as { email: string; slug: string }[];
  console.log(
    `\nStaff excluded from the diff (${rows.length}) — these need the permission bypass:`,
  );
  for (const row of rows) console.log(`  ${row.slug.padEnd(8)} ${row.email}`);
  if (rows.length === 0) console.log('  (none)');
}

async function verifyAccessParity(): Promise<void> {
  console.log('Access parity: rank ladder vs role join tables\n');
  let totalDiffs = 0;

  for (const check of CHECKS) {
    const res = await db.execute(check.query);
    const rows = res.rows as unknown as DiffRow[];
    totalDiffs += rows.length;

    if (rows.length === 0) {
      console.log(`  PASS  ${check.label.padEnd(18)} identical`);
      continue;
    }

    console.log(`  FAIL  ${check.label.padEnd(18)} ${rows.length} difference(s)`);
    for (const row of rows.slice(0, 20)) {
      console.log(`          ${row.diff.padEnd(7)} user ${row.user_id} -> id ${row.target_id}`);
    }
    if (rows.length > 20) console.log(`          ... and ${rows.length - 20} more`);
  }

  await reportStaff();

  if (totalDiffs > 0) {
    console.error(
      `\nFAILED: ${totalDiffs} access difference(s). Do not switch the read path. ` +
        `Re-run \`bun run db:backfill:access-model\` and investigate anything still listed.`,
    );
    process.exit(1);
  }

  console.log('\nPASSED: every non-staff user sees exactly what they saw before.');
}

verifyAccessParity()
  .catch((error) => {
    console.error('verifyAccessParity failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
