import crypto from 'node:crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import bcrypt from 'bcryptjs';
import { and, asc, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import {
  oauthAccounts,
  refreshTokens,
  roles,
  userProfiles,
  userRoles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { hashToken, signAccessToken, signRefreshToken, verifyRefreshToken } from '../../lib/jwt.js';
import { getUserAuthContext } from '../../lib/rbac.js';
import { s3Client } from '../../lib/s3.js';
import { getPreferenceString } from '../config/config.service.js';
import { sendTemplatedEmail } from '../mail/mail.service.js';
import {
  confirmVerificationCode,
  ensureSignupCode,
  isAwaitingVerification,
  isSignupOtpRequired,
  issueVerificationCode,
  resendVerificationCode,
} from './verification.service.js';
import { assertNotLocked, clearFailedLogins, recordFailedLogin } from './lockout.service.js';
import type {
  AvatarUploadBody,
  GoogleAuthBody,
  GoogleLinkBody,
  LoginBody,
  RegisterBody,
  UpdateMeBody,
} from './auth.schema.js';

const BCRYPT_ROUNDS = 12;
const DEFAULT_ROLE_SLUG = 'default';
const MAX_CONCURRENT_DEVICES = 1;

const googleClient = env.GOOGLE_CLIENT_ID ? new OAuth2Client(env.GOOGLE_CLIENT_ID) : null;

async function verifyGoogleIdToken(idToken: string) {
  if (!googleClient || !env.GOOGLE_CLIENT_ID) {
    throw new AppError(503, 'OAUTH_NOT_CONFIGURED', 'Google OAuth is not configured on the server');
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch {
    throw new AppError(401, 'INVALID_GOOGLE_TOKEN', 'Invalid or expired Google ID token');
  }

  if (!payload?.sub || !payload.email || !payload.email_verified) {
    throw new AppError(401, 'INVALID_GOOGLE_TOKEN', 'Google account email is not verified');
  }

  return {
    googleSub: payload.sub,
    email: payload.email.toLowerCase(),
    firstName: payload.given_name ?? payload.name ?? payload.email.split('@')[0] ?? 'Learner',
    lastName: payload.family_name ?? null,
    avatarUrl: payload.picture ?? null,
  };
}

export function generateUsernameCandidate(email: string): string {
  const base = (email.split('@')[0] ?? 'user').replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base.slice(0, 20)}_${suffix}`;
}

async function issueSessionTokens(
  userId: number,
  publicId: string,
  deviceInfo?: string,
  enforceDeviceLimit = true,
) {
  const now = new Date();
  if (enforceDeviceLimit) {
    const activeSessions = await db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.userId, userId),
          isNull(refreshTokens.revokedAt),
          isNull(refreshTokens.deletedAt),
          gt(refreshTokens.expiresAt, now),
        ),
      )
      .orderBy(asc(refreshTokens.createdAt), asc(refreshTokens.id));

    const excessCount = activeSessions.length - (MAX_CONCURRENT_DEVICES - 1);
    if (excessCount > 0) {
      const idsToRevoke = activeSessions.slice(0, excessCount).map((s) => s.id);
      await db
        .update(refreshTokens)
        .set({ revokedAt: now, revokedReason: 'device_limit' })
        .where(inArray(refreshTokens.id, idsToRevoke));
    }
  }

  const refresh = await signRefreshToken(publicId);
  const [insertedRefresh] = await db
    .insert(refreshTokens)
    .values({
      userId,
      tokenHash: refresh.tokenHash,
      deviceInfo: deviceInfo ?? null,
      expiresAt: refresh.expiresAt,
    })
    .returning({ id: refreshTokens.id });

  const accessToken = await signAccessToken(publicId, insertedRefresh?.id);

  const [authCtx, profile] = await Promise.all([
    getUserAuthContext(publicId),
    db
      .select({
        firstName: userProfiles.firstName,
        lastName: userProfiles.lastName,
        avatarUrl: userProfiles.avatarUrl,
      })
      .from(userProfiles)
      .where(and(eq(userProfiles.userId, userId), isNull(userProfiles.deletedAt)))
      .limit(1)
      .then((rows) => rows[0]),
  ]);

  return {
    accessToken,
    refreshToken: refresh.token,
    user: {
      id: authCtx.publicId,
      username: authCtx.username,
      email: authCtx.email,
      firstName: profile?.firstName ?? authCtx.username,
      lastName: profile?.lastName ?? null,
      avatarUrl: await resolveAvatarUrl(profile?.avatarUrl),
      roles: authCtx.roles,
      permissions: authCtx.permissions,
      maxRank: authCtx.maxRank,
    },
  };
}

/**
 * Hands an unconfirmed account to whoever is registering the address now.
 * Everything the form supplies is overwritten, including the password, so
 * nothing from the abandoned attempt survives; a fresh code goes out and the
 * account stays shut until it is entered.
 */
async function reclaimUnverifiedAccount(userId: number, input: RegisterBody) {
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        username: input.username,
        phone: input.phone ?? null,
        passwordHash,
      })
      .where(eq(users.id, userId));

    await tx
      .insert(userProfiles)
      .values({
        userId,
        firstName: input.firstName,
        lastName: input.lastName ?? null,
      })
      .onConflictDoUpdate({
        target: userProfiles.userId,
        set: { firstName: input.firstName, lastName: input.lastName ?? null },
      });

    // The first attempt may have died before the role was attached, or the
    // account may predate the default role entirely.
    const [defaultRole] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.slug, DEFAULT_ROLE_SLUG), isNull(roles.deletedAt)))
      .limit(1);

    if (defaultRole) {
      await tx.insert(userRoles).values({ userId, roleId: defaultRole.id }).onConflictDoNothing();
    }
  });

  const { expiresAt } = await issueVerificationCode({
    userId,
    email: input.email,
    studentName: input.firstName,
  });

  return {
    verificationRequired: true as const,
    email: input.email,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function registerWithPassword(input: RegisterBody, deviceInfo?: string) {
  const existing = await db
    .select({ id: users.id, email: users.email, username: users.username, phone: users.phone })
    .from(users)
    .where(
      and(
        isNull(users.deletedAt),
        or(
          eq(users.email, input.email),
          eq(users.username, input.username),
          input.phone ? eq(users.phone, input.phone) : undefined,
        ),
      ),
    );

  const emailOwner = existing.find((row) => row.email === input.email);
  const usernameOwner = existing.find((row) => row.username === input.username);
  const phoneOwner = input.phone ? existing.find((row) => row.phone === input.phone) : undefined;

  // An abandoned signup leaves a real row behind. The address is taken, the
  // password is one nobody finished choosing, and the form can only say it
  // exists - there is no way forward from there. Nobody is behind an account
  // that never confirmed its address, so this registration takes it over
  // instead of stranding the address for good.
  if (emailOwner && (await isAwaitingVerification(emailOwner.id))) {
    if (usernameOwner && usernameOwner.id !== emailOwner.id) {
      throw new AppError(409, 'USERNAME_EXISTS', 'This username is already taken');
    }
    if (phoneOwner && phoneOwner.id !== emailOwner.id) {
      throw new AppError(409, 'PHONE_EXISTS', 'An account with this phone number already exists');
    }
    return reclaimUnverifiedAccount(emailOwner.id, input);
  }

  if (emailOwner) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
  }
  if (usernameOwner) {
    throw new AppError(409, 'USERNAME_EXISTS', 'This username is already taken');
  }
  if (phoneOwner) {
    throw new AppError(409, 'PHONE_EXISTS', 'An account with this phone number already exists');
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  const created = await db.transaction(async (tx) => {
    const [newUser] = await tx
      .insert(users)
      .values({
        username: input.username,
        email: input.email,
        phone: input.phone ?? null,
        passwordHash,
        lastLoginAt: new Date(),
      })
      .returning({ id: users.id, publicId: users.publicId });

    if (!newUser) {
      throw new AppError(500, 'USER_CREATE_FAILED', 'Failed to create user');
    }

    await tx.insert(userProfiles).values({
      userId: newUser.id,
      firstName: input.firstName,
      lastName: input.lastName ?? null,
    });

    const [defaultRole] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.slug, DEFAULT_ROLE_SLUG), isNull(roles.deletedAt)))
      .limit(1);

    if (defaultRole) {
      await tx.insert(userRoles).values({
        userId: newUser.id,
        roleId: defaultRole.id,
      });
    }

    return newUser;
  });

  if (await isSignupOtpRequired()) {
    // No tokens yet. The welcome email waits too, so the first thing in the
    // inbox is the code and not a "you're all set" that is not true.
    const { expiresAt } = await issueVerificationCode({
      userId: created.id,
      email: input.email,
      studentName: input.firstName,
    });
    return {
      verificationRequired: true as const,
      email: input.email,
      expiresAt: expiresAt.toISOString(),
    };
  }

  void sendRegistrationWelcomeEmail(input.email, input.firstName, input.username);
  return issueSessionTokens(created.id, created.publicId, deviceInfo);
}

/** Confirms a signup code and, on success, starts the session it was holding. */
export async function verifySignupEmail(input: {
  email: string;
  code: string;
  deviceInfo?: string;
}) {
  const email = input.email.toLowerCase();
  const [user] = await db
    .select({
      id: users.id,
      publicId: users.publicId,
      username: users.username,
      isActive: users.isActive,
    })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)))
    .limit(1);

  if (!user) {
    throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'No account found for that email address');
  }
  if (!user.isActive) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
  }

  await confirmVerificationCode(user.id, input.code);

  const [profile] = await db
    .select({ firstName: userProfiles.firstName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, user.id))
    .limit(1);

  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  void sendRegistrationWelcomeEmail(email, profile?.firstName ?? user.username, user.username);
  return issueSessionTokens(user.id, user.publicId, input.deviceInfo);
}

/**
 * Sends the signup code again. Answers the same whether or not the address is
 * one of ours, so this cannot be used to find out who has an account — except
 * for the throttling errors, which only reach someone who already has one.
 */
export async function resendSignupVerification(input: { email: string }) {
  const email = input.email.toLowerCase();
  const [user] = await db
    .select({ id: users.id, username: users.username, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)))
    .limit(1);

  if (!user || user.emailVerifiedAt) {
    return { sent: true as const };
  }

  const [profile] = await db
    .select({ firstName: userProfiles.firstName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, user.id))
    .limit(1);

  await resendVerificationCode({
    userId: user.id,
    email,
    studentName: profile?.firstName ?? user.username,
  });
  return { sent: true as const };
}

function sendRegistrationWelcomeEmail(email: string, studentName: string, username: string): void {
  void (async () => {
    const templateKey = await getPreferenceString(
      'registration_email_template_key',
      'email_registration_welcome',
    );
    await sendTemplatedEmail({
      to: email,
      templateKey,
      variables: {
        student_name: studentName || username,
        email,
        username,
      },
    });
  })().catch((err) => {
    console.warn('Registration welcome email failed:', err);
  });
}

export async function loginWithPassword(input: LoginBody) {
  const identifier = input.identifier.toLowerCase();

  const [user] = await db
    .select({
      id: users.id,
      publicId: users.publicId,
      email: users.email,
      username: users.username,
      passwordHash: users.passwordHash,
      isActive: users.isActive,
      failedLoginAttempts: users.failedLoginAttempts,
      lockedUntil: users.lockedUntil,
    })
    .from(users)
    .where(
      and(isNull(users.deletedAt), or(eq(users.email, identifier), eq(users.username, identifier))),
    )
    .limit(1);

  if (!user || !user.passwordHash) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password');
  }

  if (!user.isActive) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
  }

  // Before the bcrypt compare, which is the point: a locked account costs an
  // attacker a database read rather than a hash.
  assertNotLocked(user.lockedUntil);

  const isMatch = await bcrypt.compare(input.password, user.passwordHash);
  if (!isMatch) {
    await recordFailedLogin(user.id, user.failedLoginAttempts);
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password');
  }

  // Only accounts created while signup OTP was on can be awaiting it, so this
  // cannot shut out anyone who registered before the feature existed.
  // Cleared on a correct password even if a later gate rejects the sign-in:
  // whoever typed it is not the attacker this counter exists to slow down.
  await clearFailedLogins(user.id, user.failedLoginAttempts);

  if (await isAwaitingVerification(user.id)) {
    // The password was right, so this is the account's owner at a screen
    // that cannot let them in. Refusing alone would strand them exactly as
    // registration used to: put a usable code in their inbox and answer in
    // the shape the client already routes to the confirmation step.
    const [profile] = await db
      .select({ firstName: userProfiles.firstName })
      .from(userProfiles)
      .where(eq(userProfiles.userId, user.id))
      .limit(1);

    const { expiresAt } = await ensureSignupCode({
      userId: user.id,
      email: user.email,
      studentName: profile?.firstName ?? user.username,
    });

    return {
      verificationRequired: true as const,
      email: user.email,
      expiresAt: expiresAt.toISOString(),
    };
  }

  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));

  return issueSessionTokens(user.id, user.publicId, input.deviceInfo);
}

export async function loginOrRegisterWithGoogle(input: GoogleAuthBody) {
  const google = await verifyGoogleIdToken(input.idToken);

  const [linked] = await db
    .select({ userId: oauthAccounts.userId })
    .from(oauthAccounts)
    .where(
      and(
        eq(oauthAccounts.provider, 'google'),
        eq(oauthAccounts.providerAccountId, google.googleSub),
        isNull(oauthAccounts.deletedAt),
      ),
    )
    .limit(1);

  if (linked) {
    const [existingUser] = await db
      .select({ id: users.id, publicId: users.publicId, isActive: users.isActive })
      .from(users)
      .where(and(eq(users.id, linked.userId), isNull(users.deletedAt)))
      .limit(1);

    if (!existingUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists');
    }
    if (!existingUser.isActive) {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
    }

    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, existingUser.id));
    return issueSessionTokens(existingUser.id, existingUser.publicId, input.deviceInfo);
  }

  const [emailOwner] = await db
    .select({
      id: users.id,
      publicId: users.publicId,
      isActive: users.isActive,
    })
    .from(users)
    .where(and(eq(users.email, google.email), isNull(users.deletedAt)))
    .limit(1);

  if (emailOwner) {
    if (!emailOwner.isActive) {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
    }

    // Verified Google email matches existing user: auto-link & fill missing profile fields
    await db.transaction(async (tx) => {
      await tx.insert(oauthAccounts).values({
        userId: emailOwner.id,
        provider: 'google',
        providerAccountId: google.googleSub,
      });

      const [existingProfile] = await tx
        .select({
          userId: userProfiles.userId,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
          avatarUrl: userProfiles.avatarUrl,
        })
        .from(userProfiles)
        .where(eq(userProfiles.userId, emailOwner.id))
        .limit(1);

      if (!existingProfile) {
        await tx.insert(userProfiles).values({
          userId: emailOwner.id,
          firstName: google.firstName,
          lastName: google.lastName,
          avatarUrl: google.avatarUrl,
        });
      } else {
        await tx
          .update(userProfiles)
          .set({
            firstName: existingProfile.firstName?.trim()
              ? existingProfile.firstName
              : google.firstName,
            lastName: existingProfile.lastName?.trim() ? existingProfile.lastName : google.lastName,
            avatarUrl: existingProfile.avatarUrl?.trim()
              ? existingProfile.avatarUrl
              : google.avatarUrl,
            updatedAt: new Date(),
          })
          .where(eq(userProfiles.userId, emailOwner.id));
      }

      await tx
        .update(users)
        .set({ emailVerifiedAt: new Date(), lastLoginAt: new Date() })
        .where(eq(users.id, emailOwner.id));
    });

    return issueSessionTokens(emailOwner.id, emailOwner.publicId, input.deviceInfo);
  }

  const created = await db.transaction(async (tx) => {
    const [newUser] = await tx
      .insert(users)
      .values({
        username: generateUsernameCandidate(google.email),
        email: google.email,
        passwordHash: null,
        // Google rejects the ID token unless the address is verified, so there
        // is nothing left for us to confirm.
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
      })
      .returning({ id: users.id, publicId: users.publicId });

    if (!newUser) {
      throw new AppError(500, 'USER_CREATE_FAILED', 'Failed to create OAuth user');
    }

    await tx.insert(userProfiles).values({
      userId: newUser.id,
      firstName: google.firstName,
      lastName: google.lastName,
      avatarUrl: google.avatarUrl,
    });

    await tx.insert(oauthAccounts).values({
      userId: newUser.id,
      provider: 'google',
      providerAccountId: google.googleSub,
    });

    const [defaultRole] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.slug, DEFAULT_ROLE_SLUG), isNull(roles.deletedAt)))
      .limit(1);

    if (defaultRole) {
      await tx.insert(userRoles).values({
        userId: newUser.id,
        roleId: defaultRole.id,
      });
    }

    return newUser;
  });

  void sendRegistrationWelcomeEmail(
    google.email,
    google.firstName || google.email.split('@')[0] || 'Learner',
    google.email.split('@')[0] || 'learner',
  );
  return issueSessionTokens(created.id, created.publicId, input.deviceInfo);
}

export async function linkGoogleAccount(input: GoogleLinkBody) {
  const google = await verifyGoogleIdToken(input.idToken);

  const [user] = await db
    .select({
      id: users.id,
      publicId: users.publicId,
      passwordHash: users.passwordHash,
      isActive: users.isActive,
    })
    .from(users)
    .where(and(eq(users.email, google.email), isNull(users.deletedAt)))
    .limit(1);

  if (!user || !user.passwordHash) {
    throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'No password-based account found for this email');
  }

  if (!user.isActive) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
  }

  const isMatch = await bcrypt.compare(input.password, user.passwordHash);
  if (!isMatch) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect password');
  }

  await db.transaction(async (tx) => {
    const [alreadyLinked] = await tx
      .select({ id: oauthAccounts.id })
      .from(oauthAccounts)
      .where(
        and(
          eq(oauthAccounts.provider, 'google'),
          eq(oauthAccounts.providerAccountId, google.googleSub),
          isNull(oauthAccounts.deletedAt),
        ),
      )
      .limit(1);

    if (!alreadyLinked) {
      await tx.insert(oauthAccounts).values({
        userId: user.id,
        provider: 'google',
        providerAccountId: google.googleSub,
      });
    }

    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  });

  return issueSessionTokens(user.id, user.publicId, input.deviceInfo);
}

/**
 * How long after a rotation a replay of the old token is still treated as a
 * race rather than a theft.
 *
 * Two tabs can both decide to refresh in the same instant: one rotates, the
 * other is already in flight with the token that just died. That is normal,
 * and the client handles it by re-reading the session the winner wrote. Only
 * a replay well after the rotation means two parties genuinely hold the same
 * token.
 */
const REPLAY_GRACE_MS = 30_000;

/**
 * Decides whether a replayed refresh token is a stolen one, and if so ends
 * every session that account has.
 *
 * The reason the token was revoked is what makes this safe. With a one-device
 * cap, a phone signing in kicks the laptop; the laptop then refreshes with a
 * token that is revoked but perfectly innocent. Treating that as theft would
 * sign the person out of the phone they are holding. Only 'rotated' tokens
 * can indicate a leak, because only those were replaced while still in use.
 */
async function handleRevokedTokenReplay(
  tokenId: number,
  userId: number,
  revokedAt: Date,
  revokedReason: string | null,
): Promise<void> {
  if (revokedReason !== 'rotated') return;
  if (Date.now() - revokedAt.getTime() < REPLAY_GRACE_MS) return;

  const now = new Date();
  await db
    .update(refreshTokens)
    .set({ revokedAt: now, revokedReason: 'reuse_detected' })
    .where(
      and(
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
        isNull(refreshTokens.deletedAt),
      ),
    );

  // Mark the replayed token too, so the log shows which one was presented.
  await db
    .update(refreshTokens)
    .set({ revokedReason: 'reuse_detected' })
    .where(eq(refreshTokens.id, tokenId));
}

export async function rotateRefreshToken(refreshToken: string, deviceInfo?: string) {
  let payload;
  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  }

  const tokenHash = hashToken(refreshToken);
  const [stored] = await db
    .select({
      id: refreshTokens.id,
      userId: refreshTokens.userId,
      revokedAt: refreshTokens.revokedAt,
      revokedReason: refreshTokens.revokedReason,
      expiresAt: refreshTokens.expiresAt,
    })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.deletedAt)))
    .limit(1);

  if (stored?.revokedAt) {
    await handleRevokedTokenReplay(
      stored.id,
      stored.userId,
      stored.revokedAt,
      stored.revokedReason,
    );
    throw new AppError(
      401,
      'SESSION_REVOKED',
      'You have been signed out because this account signed in on another device',
    );
  }

  if (!stored || stored.expiresAt <= new Date()) {
    throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  }

  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date(), revokedReason: 'rotated' })
    .where(eq(refreshTokens.id, stored.id));

  return issueSessionTokens(stored.userId, payload.sub, deviceInfo, false);
}

export async function revokeRefreshToken(refreshToken: string): Promise<void> {
  const tokenHash = hashToken(refreshToken);
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date(), revokedReason: 'logout' })
    .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));
}

function calculateAge(dateStr: string): number {
  const parts = dateStr.split('-').map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(dob.getTime()) ||
    dob.getUTCFullYear() !== year ||
    dob.getUTCMonth() !== month - 1 ||
    dob.getUTCDate() !== day ||
    year < 1900
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Enter a valid birthday');
  }
  const now = new Date();
  if (dob.getTime() > now.getTime()) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Birthday cannot be in the future');
  }
  let age = now.getUTCFullYear() - year;
  const monthDiff = now.getUTCMonth() + 1 - month;
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < day)) {
    age -= 1;
  }
  return Math.max(0, age);
}

async function resolveAvatarUrl(raw: string | null | undefined): Promise<string | null> {
  if (!raw) return null;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  try {
    const command = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: raw });
    return await getSignedUrl(
      s3Client as unknown as Parameters<typeof getSignedUrl>[0],
      command as unknown as Parameters<typeof getSignedUrl>[1],
      { expiresIn: 60 * 60 * 24 },
    );
  } catch {
    return null;
  }
}

function computeProfileCompletion(profile: {
  firstName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  state: string | null;
  city: string | null;
  country: string | null;
}): number {
  const checks = [
    Boolean(profile.firstName?.trim()),
    Boolean(profile.avatarUrl?.trim()),
    Boolean(profile.bio?.trim()),
    Boolean(profile.dateOfBirth),
    Boolean(profile.gender?.trim()),
    Boolean(profile.state?.trim()),
    Boolean(profile.city?.trim()),
    Boolean(profile.country?.trim()),
  ];
  const filled = checks.filter(Boolean).length;
  return Math.round((filled / checks.length) * 100);
}

export async function createAvatarUploadUrl(publicId: string, input: AvatarUploadBody) {
  const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const objectKey = `avatars/${publicId}/${crypto.randomUUID()}-${safeName}`;
  const expiresInSeconds = 900;

  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: objectKey,
    ContentType: input.mimeType,
  });

  const uploadUrl = await getSignedUrl(
    s3Client as unknown as Parameters<typeof getSignedUrl>[0],
    command as unknown as Parameters<typeof getSignedUrl>[1],
    { expiresIn: expiresInSeconds },
  );

  return { uploadUrl, objectKey, expiresInSeconds };
}

/**
 * Updates the signed-in user's own profile. Only the fields present in the body are
 * touched, so a partial update never blanks the rest. Returns the full /me payload
 * so the client can replace its cached copy in one round trip.
 */
export async function updateMeProfile(publicId: string, input: UpdateMeBody) {
  const authCtx = await getUserAuthContext(publicId);

  const patch: Partial<typeof userProfiles.$inferInsert> = {};
  if (input.firstName !== undefined) patch.firstName = input.firstName;
  if (input.lastName !== undefined) patch.lastName = input.lastName || null;
  if (input.bio !== undefined) patch.bio = input.bio || null;
  if (input.avatarKey !== undefined) {
    if (input.avatarKey !== null && !input.avatarKey.startsWith(`avatars/${publicId}/`)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid avatar key for this user');
    }
    patch.avatarUrl = input.avatarKey;
  }
  if (input.dateOfBirth !== undefined) {
    if (input.dateOfBirth === null) {
      patch.dateOfBirth = null;
      patch.age = null;
    } else {
      patch.age = calculateAge(input.dateOfBirth);
      patch.dateOfBirth = input.dateOfBirth;
    }
  }
  if (input.gender !== undefined) patch.gender = input.gender;
  if (input.city !== undefined) patch.city = input.city || null;
  if (input.state !== undefined) patch.state = input.state || null;
  if (input.country !== undefined) patch.country = input.country || null;

  if (Object.keys(patch).length > 0) {
    const [updated] = await db
      .update(userProfiles)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(userProfiles.userId, authCtx.userId), isNull(userProfiles.deletedAt)))
      .returning({ userId: userProfiles.userId });

    if (!updated) {
      throw new AppError(404, 'PROFILE_NOT_FOUND', 'User profile not found');
    }
  }

  return getMeProfile(publicId);
}

export async function getMeProfile(publicId: string) {
  const authCtx = await getUserAuthContext(publicId);

  const [userRow] = await db
    .select({
      phone: users.phone,
      isActive: users.isActive,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(eq(users.id, authCtx.userId))
    .limit(1);

  const [profile] = await db
    .select({
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      avatarUrl: userProfiles.avatarUrl,
      headline: userProfiles.headline,
      bio: userProfiles.bio,
      location: userProfiles.location,
      dateOfBirth: userProfiles.dateOfBirth,
      gender: userProfiles.gender,
      city: userProfiles.city,
      state: userProfiles.state,
      country: userProfiles.country,
      socialLinks: userProfiles.socialLinks,
      isPublic: userProfiles.isPublic,
    })
    .from(userProfiles)
    .where(and(eq(userProfiles.userId, authCtx.userId), isNull(userProfiles.deletedAt)))
    .limit(1);

  if (!userRow || !profile) {
    throw new AppError(404, 'PROFILE_NOT_FOUND', 'User profile not found');
  }

  const avatarUrl = await resolveAvatarUrl(profile.avatarUrl);
  const completionPercent = computeProfileCompletion(profile);
  const validGender: 'Male' | 'Female' | 'Other' | null =
    profile.gender === 'Male' || profile.gender === 'Female' || profile.gender === 'Other'
      ? profile.gender
      : null;

  return {
    user: {
      id: authCtx.publicId,
      username: authCtx.username,
      email: authCtx.email,
      phone: userRow.phone,
      isActive: userRow.isActive,
      lastLoginAt: userRow.lastLoginAt ? userRow.lastLoginAt.toISOString() : null,
    },
    profile: {
      firstName: profile.firstName,
      lastName: profile.lastName,
      avatarUrl,
      headline: profile.headline,
      bio: profile.bio,
      location: profile.location,
      dateOfBirth: profile.dateOfBirth,
      gender: validGender,
      city: profile.city,
      state: profile.state,
      country: profile.country,
      completionPercent,
      socialLinks: profile.socialLinks ?? null,
      isPublic: profile.isPublic,
    },
    roles: authCtx.roles,
    permissions: authCtx.permissions,
    maxRank: authCtx.maxRank,
  };
}
