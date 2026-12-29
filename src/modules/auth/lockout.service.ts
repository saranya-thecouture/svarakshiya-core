import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';

/**
 * Per-account lockout after repeated wrong passwords.
 *
 * This is the second of two layers. The first is the per-IP rate limit in
 * app.ts and auth.routes.ts, which stops one machine working through a
 * password list. This one stops a *distributed* attempt on a single account,
 * where every request comes from a different address and no IP bucket ever
 * fills.
 *
 * The lock is always temporary. Flipping `users.is_active` instead — the
 * obvious implementation — would let anyone who knows an email address
 * suspend that account permanently just by failing to log in, turning the
 * defence into the attack. `is_active` stays a decision staff make.
 */

/** Wrong attempts before anything happens at all. */
const FREE_ATTEMPTS = 5;

/**
 * How long a lock lasts, by how many attempts have piled up. Looked up from
 * the bottom, so the last threshold a count reaches wins.
 */
const LADDER: Array<{ atLeast: number; minutes: number }> = [
  { atLeast: 5, minutes: 1 },
  { atLeast: 10, minutes: 5 },
  { atLeast: 15, minutes: 15 },
  { atLeast: 20, minutes: 60 },
];

function lockMinutesFor(attempts: number): number | null {
  let chosen: number | null = null;
  for (const step of LADDER) {
    if (attempts >= step.atLeast) chosen = step.minutes;
  }
  return chosen;
}

/**
 * Refuses the attempt while a lock is live.
 *
 * This answers 429 rather than the usual 401, which does tell an attacker the
 * address exists. That is a deliberate trade: the per-IP limit already makes
 * enumeration at scale expensive, and a real person locked out of their own
 * account deserves to know why and for how long rather than meeting "invalid
 * credentials" on a password they know is right.
 */
export function assertNotLocked(lockedUntil: Date | null): void {
  if (!lockedUntil || lockedUntil <= new Date()) return;

  const seconds = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
  const wait = seconds >= 60 ? `${Math.ceil(seconds / 60)} minute(s)` : `${seconds} second(s)`;
  throw new AppError(
    429,
    'ACCOUNT_TEMPORARILY_LOCKED',
    `Too many failed sign-in attempts. Try again in ${wait}, or reset your password.`,
    { retryAfterSeconds: seconds },
  );
}

/**
 * Counts a wrong password and locks the account once the count earns it.
 *
 * The counter keeps climbing while locked, so someone hammering a locked
 * account walks up the ladder rather than resetting it every window.
 */
export async function recordFailedLogin(userId: number, currentAttempts: number): Promise<void> {
  const attempts = currentAttempts + 1;
  const minutes = lockMinutesFor(attempts);

  await db
    .update(users)
    .set({
      failedLoginAttempts: attempts,
      lockedUntil: minutes === null ? null : new Date(Date.now() + minutes * 60_000),
    })
    .where(eq(users.id, userId));
}

/** Clears the count after any successful sign-in. */
export async function clearFailedLogins(userId: number, currentAttempts: number): Promise<void> {
  // Most sign-ins are clean; skip the write when there is nothing to clear.
  if (currentAttempts === 0) return;
  await db
    .update(users)
    .set({ failedLoginAttempts: 0, lockedUntil: null })
    .where(eq(users.id, userId));
}

export const lockoutPolicy = { FREE_ATTEMPTS, LADDER } as const;
