import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { authVerifications, users } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { getPreferenceString, isFeatureEnabled } from '../config/config.service.js';
import { sendTemplatedEmail } from '../mail/mail.service.js';

/**
 * Signup confirmation codes.
 *
 * Only accounts created while signup_otp_required is on get a row here, and the
 * row is kept after it is used. That is what lets the login gate tell "created
 * under OTP and not yet confirmed" from "existed before the feature" — so
 * turning the flag on cannot lock out anyone who signed up earlier.
 *
 * Google sign-in never passes through here: Google has already verified the
 * address, and the ID token is rejected unless email_verified is true.
 */

const CODE_LENGTH = 6;
const CODE_TTL_MINUTES = 10;
/** Wrong guesses allowed before the code is burned and must be resent. */
const MAX_ATTEMPTS = 5;
/** Quiet period between sends, so the button cannot be used to mailbomb. */
const RESEND_COOLDOWN_SECONDS = 60;
/** Sends allowed per account per verification, counting the first. */
const MAX_SENDS = 5;
const BCRYPT_ROUNDS = 10;

export const OTP_TEMPLATE_KEY = 'email_signup_otp';

/** What these codes are for. Password reset and login would be siblings. */
const PURPOSE_SIGNUP = 'signup';

/**
 * How the code is delivered. Only email exists today; the column is here so
 * that adding SMS is a new value and a new sender, not a new table.
 */
const CHANNEL_EMAIL = 'email';

export async function isSignupOtpRequired(): Promise<boolean> {
  return isFeatureEnabled('signup_otp_required', false);
}

/** Six digits, uniformly drawn — Math.random is not acceptable for this. */
function generateCode(): string {
  if (env.SIGNUP_OTP_DELIVERY === 'static') {
    // env.ts refuses to boot in this mode unless the code is set and we are on
    // a developer's machine, so by here it is present and allowed.
    return env.SIGNUP_OTP_STATIC_CODE as string;
  }
  return crypto
    .randomInt(0, 10 ** CODE_LENGTH)
    .toString()
    .padStart(CODE_LENGTH, '0');
}

/**
 * The plain code to keep on the row, or null to keep only the hash.
 * Readable codes are for environments with no mailbox to check.
 */
function devCodeFor(code: string): string | null {
  return env.SIGNUP_OTP_DELIVERY === 'email' ? null : code;
}

async function sendCodeEmail(params: {
  email: string;
  studentName: string;
  code: string;
}): Promise<void> {
  const supportEmail = await getPreferenceString('support_contact_email', 'info@svarakshiya.com');
  await sendTemplatedEmail({
    to: params.email,
    templateKey: OTP_TEMPLATE_KEY,
    variables: {
      student_name: params.studentName,
      code: params.code,
      minutes: String(CODE_TTL_MINUTES),
      support_email: supportEmail,
    },
  });
}

/**
 * Issues a fresh code for a user, superseding any code still outstanding.
 * Failing to send is fatal here: silently swallowing it would leave someone
 * holding an account they can never get into.
 */
export async function issueVerificationCode(params: {
  userId: number;
  email: string;
  studentName: string;
}): Promise<{ expiresAt: Date }> {
  const code = generateCode();
  const codeHash = await bcrypt.hash(code, BCRYPT_ROUNDS);
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000);

  // Any earlier outstanding code for this purpose stops being usable. The
  // partial unique index would refuse a second live row anyway; doing it here
  // means the old code dies the moment a new one is issued.
  await db
    .update(authVerifications)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(authVerifications.userId, params.userId),
        eq(authVerifications.purpose, PURPOSE_SIGNUP),
        isNull(authVerifications.verifiedAt),
        isNull(authVerifications.deletedAt),
      ),
    );

  await db.insert(authVerifications).values({
    userId: params.userId,
    purpose: PURPOSE_SIGNUP,
    channel: CHANNEL_EMAIL,
    destination: params.email,
    codeHash,
    devCode: devCodeFor(code),
    expiresAt,
  });

  await sendCodeEmail({ email: params.email, studentName: params.studentName, code });
  return { expiresAt };
}

/** The account's outstanding signup code, if it has one. */
async function findPending(userId: number) {
  const [row] = await db
    .select()
    .from(authVerifications)
    .where(
      and(
        eq(authVerifications.userId, userId),
        eq(authVerifications.purpose, PURPOSE_SIGNUP),
        isNull(authVerifications.verifiedAt),
        isNull(authVerifications.deletedAt),
      ),
    )
    .orderBy(desc(authVerifications.id))
    .limit(1);
  return row ?? null;
}

/**
 * True when this account was created under the OTP flag and has not confirmed.
 * Accounts from before the feature have no row at all, so they answer false.
 */
export async function isAwaitingVerification(userId: number): Promise<boolean> {
  const [user] = await db
    .select({ emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user || user.emailVerifiedAt) return false;

  // Any signup row at all, confirmed or not, deleted or not: its existence is
  // what says this account was created while verification was required.
  const [row] = await db
    .select({ id: authVerifications.id })
    .from(authVerifications)
    .where(and(eq(authVerifications.userId, userId), eq(authVerifications.purpose, PURPOSE_SIGNUP)))
    .limit(1);
  return Boolean(row);
}

/**
 * Makes sure there is a code the person can use, without ever refusing.
 *
 * resendVerificationCode throws on the cooldown and on the send cap, which is
 * right when someone clicks "resend" - they asked, so they are owed an answer.
 * It is wrong on a sign-in, where the code is a side effect of getting them to
 * the confirmation screen: a 429 there would replace a screen they can act on
 * with an error they cannot. So a live code is reused as it stands, and a
 * throttled resend falls back to the code already in their inbox.
 */
export async function ensureSignupCode(params: {
  userId: number;
  email: string;
  studentName: string;
}): Promise<{ expiresAt: Date }> {
  const pending = await findPending(params.userId);
  if (!pending) {
    return issueVerificationCode(params);
  }

  const sinceLastSend = (Date.now() - pending.lastSentAt.getTime()) / 1000;
  if (sinceLastSend < RESEND_COOLDOWN_SECONDS || pending.sendCount >= MAX_SENDS) {
    return { expiresAt: pending.expiresAt };
  }

  return resendVerificationCode(params);
}
/** Checks a submitted code and, if it is right, marks the address confirmed. */
export async function confirmVerificationCode(userId: number, code: string): Promise<void> {
  const pending = await findPending(userId);
  if (!pending) {
    throw new AppError(
      400,
      'VERIFICATION_NOT_PENDING',
      'There is no confirmation code waiting for this account. Request a new one.',
    );
  }

  if (pending.expiresAt.getTime() <= Date.now()) {
    throw new AppError(
      410,
      'VERIFICATION_CODE_EXPIRED',
      'That code has expired. Request a new one.',
    );
  }

  if (pending.attempts >= MAX_ATTEMPTS) {
    throw new AppError(
      429,
      'VERIFICATION_ATTEMPTS_EXCEEDED',
      'Too many incorrect codes. Request a new one.',
    );
  }

  const matches = await bcrypt.compare(code, pending.codeHash);
  if (!matches) {
    // Counted before the error is thrown, so a failed guess always costs one.
    await db
      .update(authVerifications)
      .set({ attempts: pending.attempts + 1 })
      .where(eq(authVerifications.id, pending.id));

    const left = MAX_ATTEMPTS - (pending.attempts + 1);
    throw new AppError(
      400,
      'VERIFICATION_CODE_INVALID',
      left > 0
        ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`
        : 'That code is not right, and there are no tries left. Request a new one.',
    );
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(users).set({ emailVerifiedAt: now }).where(eq(users.id, userId));
    // Kept, not deleted: its presence is what marks the account as OTP-era.
    await tx
      .update(authVerifications)
      .set({ verifiedAt: now })
      .where(eq(authVerifications.id, pending.id));
  });
}

/** Sends the code again, within the cooldown and the per-account cap. */
export async function resendVerificationCode(params: {
  userId: number;
  email: string;
  studentName: string;
}): Promise<{ expiresAt: Date }> {
  const pending = await findPending(params.userId);
  if (!pending) {
    return issueVerificationCode(params);
  }

  const sinceLastSend = (Date.now() - pending.lastSentAt.getTime()) / 1000;
  if (sinceLastSend < RESEND_COOLDOWN_SECONDS) {
    const wait = Math.ceil(RESEND_COOLDOWN_SECONDS - sinceLastSend);
    throw new AppError(
      429,
      'VERIFICATION_RESEND_TOO_SOON',
      `Please wait ${wait} more ${wait === 1 ? 'second' : 'seconds'} before asking for another code.`,
    );
  }

  if (pending.sendCount >= MAX_SENDS) {
    throw new AppError(
      429,
      'VERIFICATION_RESEND_LIMIT',
      'Too many codes requested for this account. Contact support.',
    );
  }

  // A fresh code each time, so an older message cannot still be used.
  const code = generateCode();
  const codeHash = await bcrypt.hash(code, BCRYPT_ROUNDS);
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000);

  await db
    .update(authVerifications)
    .set({
      codeHash,
      devCode: devCodeFor(code),
      expiresAt,
      attempts: 0,
      sendCount: pending.sendCount + 1,
      lastSentAt: new Date(),
    })
    .where(eq(authVerifications.id, pending.id));

  await sendCodeEmail({ email: params.email, studentName: params.studentName, code });
  return { expiresAt };
}
