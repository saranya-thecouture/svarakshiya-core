/**
 * One-off repair: store every users.phone in canonical E.164 form.
 *
 *   bun run db:normalize-phones
 *
 * Registration used to accept almost any string, so the same number could be
 * stored as '9876543210', '+91 98765 43210' or '+919876543210'. The unique
 * index on users.phone sees those as three different numbers, so one person
 * could hold three accounts on one phone. New writes are normalised by
 * phoneSchema; this brings the rows written before that into line.
 *
 * Idempotent: a row already in E.164 is left alone. Rows it cannot parse, and
 * rows whose canonical form is already taken by someone else, are reported and
 * skipped rather than guessed at or forced into a unique-index violation.
 */
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { users } from './schema.js';
import { db, pool } from './seedDb.js';

/**
 * Existing rows predate the country picker, so a bare national number has no
 * country attached. India is assumed only as a fallback, and only when the
 * result is a valid Indian number; anything else is left untouched.
 */
const FALLBACK_COUNTRY = 'IN' as const;

function toE164(raw: string): string | null {
  const value = raw.trim();
  const direct = value.startsWith('+') ? parsePhoneNumberFromString(value) : null;
  if (direct?.isValid()) return direct.number;
  const assumed = parsePhoneNumberFromString(value, FALLBACK_COUNTRY);
  return assumed?.isValid() ? assumed.number : null;
}

async function normalizePhones(): Promise<void> {
  const rows = await db
    .select({ id: users.id, email: users.email, phone: users.phone })
    .from(users)
    .where(isNull(users.deletedAt));

  const withPhone = rows.filter((r): r is typeof r & { phone: string } => Boolean(r.phone));
  console.log(`Checking ${withPhone.length} phone number(s).\n`);

  let updated = 0;
  let alreadyCanonical = 0;
  const unparsed: string[] = [];
  const collisions: string[] = [];

  for (const row of withPhone) {
    const canonical = toE164(row.phone);

    if (canonical === null) {
      unparsed.push(`${row.email}: ${row.phone}`);
      continue;
    }
    if (canonical === row.phone) {
      alreadyCanonical += 1;
      continue;
    }

    const [taken] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.phone, canonical), isNull(users.deletedAt), ne(users.id, row.id)))
      .limit(1);

    if (taken) {
      collisions.push(
        `${row.email}: ${row.phone} -> ${canonical} (already held by user ${taken.id})`,
      );
      continue;
    }

    await db.update(users).set({ phone: canonical }).where(eq(users.id, row.id));
    console.log(`  ${row.email}: ${row.phone} -> ${canonical}`);
    updated += 1;
  }

  console.log(`\n${updated} updated, ${alreadyCanonical} already canonical.`);

  if (unparsed.length > 0) {
    console.log(`\n! ${unparsed.length} not a valid number anywhere — left as they are:`);
    for (const line of unparsed) console.log(`    ${line}`);
  }
  if (collisions.length > 0) {
    console.log(`\n! ${collisions.length} would collide with another account — left as they are:`);
    for (const line of collisions) console.log(`    ${line}`);
  }
}

normalizePhones()
  .catch((error) => {
    console.error('normalizePhones failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
