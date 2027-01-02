import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  programRoles,
  programs,
  roles,
  userProfiles,
  userRoles,
  users,
  workshopRegistrations,
} from '../../db/schema.js';
import { ensureSignupCode } from '../auth/verification.service.js';

const DEFAULT_ROLE_SLUG = 'default';

export interface GrantOutcome {
  userId: number | null;
  /** True when this payment created the account rather than finding one. */
  createdAccount: boolean;
  /** Role slugs the programme grants, whether or not they were already held. */
  grantedRoleSlugs: string[];
  /** Why nothing happened, when nothing did. */
  skipped?: string;
}

/** first.last@example.com -> firstlast, which is what the username rules allow. */
function usernameSeed(email: string, fullName: string): string {
  const fromName = fullName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const fromEmail = (email.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const seed = fromEmail || fromName || 'learner';
  return seed.slice(0, 24);
}

/**
 * A free username built from the seed.
 *
 * Usernames are unique among live accounts, and a buyer does not get to pick
 * one here, so a clash has to be resolved rather than reported.
 */
async function freeUsername(seed: string): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidate = attempt === 0 ? seed : `${seed}${attempt + 1}`;
    const [taken] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.username, candidate), isNull(users.deletedAt)))
      .limit(1);
    if (!taken) return candidate;
  }
  return `${seed}${randomBytes(4).toString('hex')}`;
}

/** Phone is unique among live accounts, so an already-used number is dropped. */
async function phoneIfFree(phone: string): Promise<string | null> {
  if (!phone) return null;
  const [taken] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.phone, phone), isNull(users.deletedAt)))
    .limit(1);
  return taken ? null : phone;
}

function splitName(fullName: string): { firstName: string; lastName: string | null } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = parts.shift() ?? 'Learner';
  return { firstName, lastName: parts.length ? parts.join(' ') : null };
}

/**
 * Creates the account a payment earned, unconfirmed.
 *
 * No password is set that anyone could use, and no password-reset link goes
 * out. The buyer claims the account by registering with the same address: that
 * path takes over an unconfirmed account, so they choose their own username and
 * password and confirm the address on the way in.
 *
 * A signup verification row is issued deliberately. It is what makes sign-in
 * refuse an unconfirmed account, so without one this would be the single
 * account that could get in without confirming anything.
 */
async function createUnclaimedAccount(reg: {
  email: string;
  fullName: string;
  whatsapp: string;
}): Promise<number> {
  const username = await freeUsername(usernameSeed(reg.email, reg.fullName));
  const phone = await phoneIfFree(reg.whatsapp);
  const { firstName, lastName } = splitName(reg.fullName);

  // Unguessable and never sent anywhere: the column is not null-friendly for
  // password sign-in, and leaving it empty would be a blank password.
  const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);

  const userId = await db.transaction(async (tx): Promise<number> => {
    const [created] = await tx
      .insert(users)
      .values({ username, email: reg.email, phone, passwordHash })
      .returning({ id: users.id });

    if (!created) throw new Error('failed to create account for paid registration');

    await tx.insert(userProfiles).values({ userId: created.id, firstName, lastName });

    const [defaultRole] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.slug, DEFAULT_ROLE_SLUG), isNull(roles.deletedAt)))
      .limit(1);

    if (defaultRole) {
      await tx.insert(userRoles).values({ userId: created.id, roleId: defaultRole.id });
    }

    return created.id;
  });

  await ensureSignupCode({ userId, email: reg.email, studentName: firstName });
  return userId;
}

/**
 * Gives a paid registration what it bought.
 *
 * Finds the buyer's account by address or creates one, then attaches every role
 * the programme grants. Safe to call twice for the same registration: both the
 * verify call and the webhook can land, and a buyer may hold a role already.
 */
export async function grantProgramAccess(
  reg: typeof workshopRegistrations.$inferSelect,
): Promise<GrantOutcome> {
  const [program] = await db
    .select({
      id: programs.id,
      accessDurationDays: programs.accessDurationDays,
    })
    .from(programs)
    .where(and(eq(programs.slug, reg.program), isNull(programs.deletedAt)))
    .limit(1);

  if (!program) {
    return {
      userId: reg.userId,
      createdAccount: false,
      grantedRoleSlugs: [],
      skipped: 'no_program',
    };
  }

  const granted = await db
    .select({ roleId: programRoles.roleId, slug: roles.slug })
    .from(programRoles)
    .innerJoin(roles, eq(roles.id, programRoles.roleId))
    .where(
      and(
        eq(programRoles.programId, program.id),
        isNull(programRoles.deletedAt),
        isNull(roles.deletedAt),
      ),
    );

  // A programme that grants nothing needs no account. Creating one would put a
  // learner in the system with no reason to be there and nothing to sign in to.
  if (granted.length === 0) {
    return {
      userId: reg.userId,
      createdAccount: false,
      grantedRoleSlugs: [],
      skipped: 'program_grants_nothing',
    };
  }

  let userId = reg.userId;
  let createdAccount = false;

  if (!userId) {
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, reg.email), isNull(users.deletedAt)))
      .limit(1);

    if (existing) {
      userId = existing.id;
    } else {
      userId = await createUnclaimedAccount(reg);
      createdAccount = true;
    }
  }

  const expiresAt =
    program.accessDurationDays === null
      ? null
      : new Date(Date.now() + program.accessDurationDays * 24 * 60 * 60 * 1000);

  // A role row survives being revoked, so plain insert-or-ignore would leave a
  // previously revoked grant revoked. Paying again has to bring it back.
  for (const role of granted) {
    await db
      .insert(userRoles)
      .values({ userId, roleId: role.roleId, expiresAt })
      .onConflictDoUpdate({
        target: [userRoles.userId, userRoles.roleId],
        set: { revokedAt: null, expiresAt, assignedAt: new Date() },
      });
  }

  if (reg.userId !== userId) {
    await db
      .update(workshopRegistrations)
      .set({ userId })
      .where(eq(workshopRegistrations.id, reg.id));
  }

  return { userId, createdAccount, grantedRoleSlugs: granted.map((r: { slug: string }) => r.slug) };
}

/** Roles a programme grants, for the admin screen and for tests. */
export async function programRoleSlugs(programSlug: string): Promise<string[]> {
  const rows = await db
    .select({ slug: roles.slug })
    .from(programs)
    .innerJoin(programRoles, eq(programRoles.programId, programs.id))
    .innerJoin(roles, eq(roles.id, programRoles.roleId))
    .where(
      and(
        eq(programs.slug, programSlug),
        isNull(programs.deletedAt),
        isNull(programRoles.deletedAt),
        isNull(roles.deletedAt),
      ),
    );
  return rows.map((r: { slug: string }) => r.slug);
}
