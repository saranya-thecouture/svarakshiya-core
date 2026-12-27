import { and, desc, eq, isNull } from 'drizzle-orm';
import { db, pool } from './index.js';
import { authVerifications, users } from './schema.js';

/**
 * Print the current signup confirmation code for an address.
 *
 * For environments that have no mailbox to check. It can only ever work where
 * SIGNUP_OTP_DELIVERY keeps a readable code; under the production default only
 * the hash is stored, and there is deliberately nothing here to show.
 *
 *   bun run otp:show someone@example.com
 */
async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) {
    console.error('Usage: bun run otp:show <email>');
    process.exitCode = 1;
    return;
  }

  const [row] = await db
    .select({
      devCode: authVerifications.devCode,
      expiresAt: authVerifications.expiresAt,
      verifiedAt: authVerifications.verifiedAt,
      attempts: authVerifications.attempts,
    })
    .from(authVerifications)
    .innerJoin(users, eq(users.id, authVerifications.userId))
    .where(and(eq(users.email, email), isNull(authVerifications.deletedAt)))
    .orderBy(desc(authVerifications.createdAt))
    .limit(1);

  if (!row) {
    console.log(`No confirmation code outstanding for ${email}.`);
    return;
  }

  if (!row.devCode) {
    console.log(
      `A code was issued for ${email}, but only its hash was kept — this environment delivers codes by email.`,
    );
    return;
  }

  const expired = row.expiresAt <= new Date();
  console.log(`code:    ${row.devCode}`);
  console.log(`expires: ${row.expiresAt.toISOString()}${expired ? '  (already expired)' : ''}`);
  if (row.verifiedAt) console.log(`verified: ${row.verifiedAt.toISOString()}`);
  if (row.attempts > 0) console.log(`wrong guesses so far: ${row.attempts}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
