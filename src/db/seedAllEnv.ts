import bcrypt from 'bcryptjs';
import { and, eq, isNull, notInArray } from 'drizzle-orm';
import { db, pool } from './seedDb.js';
import {
  apiPermissions,
  appPreferences,
  featureFlags,
  permissions,
  programs,
  rolePermissions,
  roles,
  templates,
  userProfiles,
  userRoles,
  users,
} from './schema.js';
import { BRAND_NAME } from '../config/brand.js';
import { DEFAULT_TEMPLATE_SEEDS } from '../modules/config/email-templates.defaults.js';

/**
 * The two offerings that already have a page on the landing site. They move
 * here so price, open/closed and the pass prefix are Admin's to change; the
 * pages themselves stay in code, where the copy was written and checked.
 *
 * registrationMode mirrors what each page does today, so seeding changes
 * nothing a visitor sees: the blouse masterclass takes payment, the kurti one
 * collects interest.
 */
const SEED_PROGRAMS = [
  {
    slug: '2-day-blouse-masterclass',
    title: '2-Day Live Blouse Masterclass: Deep Neck – 3-Dart Choli Blouse',
    priceInr: 1999,
    mrpInr: 14999,
    registrationMode: 'open',
    legacyPreferenceKey: 'workshop_blouse_price_inr',
  },
  {
    slug: '3-hour-kurti-masterclass',
    title: '3-Hour Live Kurti Pattern Making Masterclass',
    priceInr: 199,
    mrpInr: null,
    registrationMode: 'closed',
    legacyPreferenceKey: 'workshop_kurti_price_inr',
  },
] as const;

const ALL_ENV_ROLES = [
  { slug: 'default', name: 'Default Member', rank: 0, isSystem: true },
  { slug: 'bronze', name: 'Bronze Member', rank: 10, isSystem: true },
  { slug: 'silver', name: 'Silver Member', rank: 20, isSystem: true },
  { slug: 'gold', name: 'Gold Member', rank: 30, isSystem: true },
  { slug: 'platinum', name: 'Platinum Member', rank: 40, isSystem: true },
  { slug: 'diamond', name: 'Diamond Member', rank: 50, isSystem: true },
  { slug: 'support', name: 'Support', rank: 60, isSystem: true },
  { slug: 'admin', name: 'Admin / Mentor', rank: 100, isSystem: true },
] as const;

const ALL_ENV_PERMISSIONS = [
  {
    key: 'courses:read',
    module: 'courses',
    description: 'Browse and view courses within role rank',
  },
  {
    key: 'community:read',
    module: 'community',
    description: 'Read community sections, channels, posts, DMs, and notifications',
  },
  {
    key: 'community:write',
    module: 'community',
    description: 'Create community posts, comments, likes, and send DMs',
  },
  {
    key: 'support:respond',
    module: 'support',
    description: 'View and respond to learner support conversations',
  },
  {
    key: 'progress:read:all',
    module: 'courses',
    description: "View every learner's progress in a course",
  },
  { key: 'admin:access', module: 'admin', description: 'Access admin management APIs' },
] as const;

const ALL_ENV_API_PERMISSIONS = [
  { method: 'GET', routePattern: '/health', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/register', isPublic: true, permissionKey: null },
  {
    method: 'POST',
    routePattern: '/api/v1/auth/verify-email',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/auth/resend-verification',
    isPublic: true,
    permissionKey: null,
  },
  { method: 'POST', routePattern: '/api/v1/auth/login', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google/link', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/refresh', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/logout', isPublic: true, permissionKey: null },
  { method: 'GET', routePattern: '/api/v1/auth/me', isPublic: false, permissionKey: null },
  { method: 'PATCH', routePattern: '/api/v1/auth/me', isPublic: false, permissionKey: null },
  {
    method: 'POST',
    routePattern: '/api/v1/auth/me/avatar-upload',
    isPublic: false,
    permissionKey: null,
  },
  {
    method: 'GET',
    routePattern: '/api/v1/courses',
    isPublic: false,
    permissionKey: 'courses:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/courses/:courseId',
    isPublic: false,
    permissionKey: 'courses:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/courses/:courseId/progress',
    isPublic: false,
    permissionKey: 'progress:read:all',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/courses/:courseId/lessons/:lessonId/progress',
    isPublic: false,
    permissionKey: 'courses:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/courses/:courseId/lessons/:lessonId/playback',
    isPublic: false,
    permissionKey: 'courses:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/courses/:courseId/lessons/:lessonId/video-upload',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/courses/:courseId/lessons/:lessonId/video-confirm',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/courses/local-hls/:lessonId/:file',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'GET',
    routePattern: '/api/v1/attachments/:attachmentId/url',
    isPublic: false,
    permissionKey: 'courses:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/attachments/presign',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/community/sections',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/community/policies',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/community/posts',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/community/posts',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/community/posts/:postId/policy',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/community/posts/:postId/comments',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/community/posts/:postId/like',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/community/comments/:commentId/like',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/messages/threads',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/messages/contacts',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/messages/threads',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/messages/support',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/messages/threads/:threadId/messages',
    isPublic: false,
    permissionKey: 'community:write',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/messages/threads/:threadId/read',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/notifications',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/notifications/:notificationId/read',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/notifications/read-all',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/roles',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/users',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/users',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/users/:userId/roles',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/users/:userId/status',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/rbac',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PUT',
    routePattern: '/api/v1/admin/roles/:slug/permissions',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/courses',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/public/workshops/pricing',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/public/workshops/create-order',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/public/workshops/verify',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/public/workshops/mark-failed',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/public/workshops/webhook',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'POST',
    routePattern: '/api/v1/public/workshops/interest',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/workshops/registrations',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/workshops/reconcile',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/workshops/audit-logs',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/workshops/interests',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/courses/cover-presign',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/courses',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/courses/:courseId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/courses/:courseId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/courses/:courseId/modules',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/modules/:moduleId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/modules/:moduleId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/courses/:courseId/modules/reorder',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/modules/:moduleId/lessons/reorder',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/modules/:moduleId/lessons',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/lessons/:lessonId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/lessons/:lessonId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/community',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/community/sections',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/community/sections/:sectionId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/community/sections/:sectionId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/community/sections/reorder',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/community/sections/:sectionId/channels/reorder',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/community/channels',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/community/channels/:channelId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/community/channels/:channelId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/community/policies',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/community/policies/:policyId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/community/policies/:policyId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/resources/presign',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/resources',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/resources/:resourceId',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/config',
    isPublic: true,
    permissionKey: null,
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/feature-flags',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/feature-flags',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/feature-flags/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/feature-flags/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/app-preferences',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/app-preferences',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/app-preferences/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/app-preferences/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/admin/templates',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/templates',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'PATCH',
    routePattern: '/api/v1/admin/templates/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'DELETE',
    routePattern: '/api/v1/admin/templates/:key',
    isPublic: false,
    permissionKey: 'admin:access',
  },
  {
    method: 'POST',
    routePattern: '/api/v1/admin/templates/:key/test-send',
    isPublic: false,
    permissionKey: 'admin:access',
  },
] as const;

const BCRYPT_ROUNDS = 12;

/**
 * Baseline staff accounts every environment needs. Learners self-register; these two do not.
 */
const BASE_USERS = [
  {
    email: 'admin@svarakshiya.com',
    username: 'admin',
    firstName: 'Svarakshiya',
    lastName: 'Admin',
    roleSlug: 'admin',
    passwordEnvVar: 'SEED_ADMIN_PASSWORD',
  },
  {
    email: 'support@svarakshiya.com',
    username: 'support',
    firstName: 'Svarakshiya',
    lastName: 'Support',
    roleSlug: 'support',
    passwordEnvVar: 'SEED_SUPPORT_PASSWORD',
  },
] as const;

/**
 * Creates the baseline staff accounts, idempotently.
 *
 * A password is never generated. An account is only created when its password env var is set
 * (SEED_ADMIN_PASSWORD / SEED_SUPPORT_PASSWORD), so a deploy can never mint a privileged
 * account with a password printed into a build log. An account that already exists keeps its
 * password untouched — only its role assignment is repaired.
 */
async function seedBaseUsers(roleIdBySlug: Map<string, number>): Promise<void> {
  for (const u of BASE_USERS) {
    const roleId = roleIdBySlug.get(u.roleSlug);
    if (!roleId) {
      console.warn(`Skipped ${u.email}: role "${u.roleSlug}" is missing.`);
      continue;
    }

    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, u.email), isNull(users.deletedAt)))
      .limit(1);

    if (existing) {
      await db.insert(userRoles).values({ userId: existing.id, roleId }).onConflictDoNothing();
      console.log(`${u.email} already exists — role "${u.roleSlug}" ensured, password untouched.`);
      continue;
    }

    const password = process.env[u.passwordEnvVar]?.trim();
    if (!password) {
      console.warn(
        `Skipped creating ${u.email}: set ${u.passwordEnvVar} to create it (no password is ever generated).`,
      );
      continue;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const [created] = await db
      .insert(users)
      .values({ username: u.username, email: u.email, passwordHash })
      .returning({ id: users.id });

    if (!created) {
      console.warn(`Failed to create ${u.email}.`);
      continue;
    }

    await db.insert(userProfiles).values({
      userId: created.id,
      firstName: u.firstName,
      lastName: u.lastName,
    });
    await db.insert(userRoles).values({ userId: created.id, roleId }).onConflictDoNothing();
    console.log(`Created ${u.email} with role "${u.roleSlug}".`);
  }
}

/**
 * Seeds system RBAC (roles, permissions, role_permissions, api_permissions) and the baseline
 * staff accounts across all environments.
 */
async function seedAllEnv(): Promise<void> {
  const roleIdBySlug = new Map<string, number>();
  for (const r of ALL_ENV_ROLES) {
    const [existing] = await db
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.slug, r.slug), isNull(roles.deletedAt)))
      .limit(1);

    if (existing) {
      roleIdBySlug.set(r.slug, existing.id);
    } else {
      const [inserted] = await db.insert(roles).values(r).returning({ id: roles.id });
      if (inserted) roleIdBySlug.set(r.slug, inserted.id);
    }
  }

  const permIdByKey = new Map<string, number>();
  for (const p of ALL_ENV_PERMISSIONS) {
    const [existing] = await db
      .select({ id: permissions.id })
      .from(permissions)
      .where(and(eq(permissions.key, p.key), isNull(permissions.deletedAt)))
      .limit(1);

    if (existing) {
      permIdByKey.set(p.key, existing.id);
    } else {
      const [inserted] = await db.insert(permissions).values(p).returning({ id: permissions.id });
      if (inserted) permIdByKey.set(p.key, inserted.id);
    }
  }

  const learnerPerms = ['courses:read', 'community:read', 'community:write'];
  for (const slug of ['default', 'bronze', 'silver', 'gold', 'platinum', 'diamond']) {
    const roleId = roleIdBySlug.get(slug);
    if (!roleId) continue;
    for (const key of learnerPerms) {
      const permId = permIdByKey.get(key);
      if (!permId) continue;
      await db
        .insert(rolePermissions)
        .values({ roleId, permissionId: permId })
        .onConflictDoNothing();
    }
  }

  const supportRoleId = roleIdBySlug.get('support');
  if (supportRoleId) {
    for (const key of [...learnerPerms, 'support:respond', 'progress:read:all']) {
      const permId = permIdByKey.get(key);
      if (!permId) continue;
      await db
        .insert(rolePermissions)
        .values({ roleId: supportRoleId, permissionId: permId })
        .onConflictDoNothing();
    }
  }

  const adminRoleId = roleIdBySlug.get('admin');
  if (adminRoleId) {
    for (const permId of permIdByKey.values()) {
      await db
        .insert(rolePermissions)
        .values({ roleId: adminRoleId, permissionId: permId })
        .onConflictDoNothing();
    }
  }

  for (const apiPerm of ALL_ENV_API_PERMISSIONS) {
    const permId = apiPerm.permissionKey ? (permIdByKey.get(apiPerm.permissionKey) ?? null) : null;
    const [existing] = await db
      .select({ id: apiPermissions.id, permissionId: apiPermissions.permissionId })
      .from(apiPermissions)
      .where(
        and(
          eq(apiPermissions.method, apiPerm.method),
          eq(apiPermissions.routePattern, apiPerm.routePattern),
          isNull(apiPermissions.deletedAt),
        ),
      )
      .limit(1);

    if (!existing) {
      await db.insert(apiPermissions).values({
        method: apiPerm.method,
        routePattern: apiPerm.routePattern,
        isPublic: apiPerm.isPublic,
        permissionId: permId,
      });
    } else if (existing.permissionId !== permId) {
      await db
        .update(apiPermissions)
        .set({ permissionId: permId })
        .where(eq(apiPermissions.id, existing.id));
    }
  }

  await seedBaseUsers(roleIdBySlug);

  // Seed default templates, feature flags, and application preferences idempotently
  for (const tpl of DEFAULT_TEMPLATE_SEEDS) {
    const [existing] = await db
      .select({ id: templates.id })
      .from(templates)
      .where(and(eq(templates.key, tpl.key), isNull(templates.deletedAt)))
      .limit(1);
    if (!existing) {
      await db.insert(templates).values({
        key: tpl.key,
        name: tpl.name,
        channel: tpl.channel,
        subject: tpl.subject,
        bodyHtml: tpl.bodyHtml,
        bodyText: tpl.bodyText,
        variables: tpl.variables,
        isActive: true,
      });
    }
  }

  const defaultFlags = [
    {
      key: 'dm_enabled',
      value: 'true',
      valueType: 'boolean' as const,
      description: 'Enable direct messages between community members',
    },
    {
      key: 'support_chat_enabled',
      value: 'true',
      valueType: 'boolean' as const,
      description: 'Enable the Support chat section for learners and staff',
    },
    {
      key: 'course_resources_enabled',
      value: 'false',
      valueType: 'boolean' as const,
      description: 'Show course-level downloadable resources',
    },
    {
      key: 'signup_otp_required',
      value: process.env.NODE_ENV === 'production' ? 'false' : 'true',
      valueType: 'boolean' as const,
      description: 'Require email OTP confirmation before activating new signups',
    },
  ];
  for (const f of defaultFlags) {
    await db.insert(featureFlags).values(f).onConflictDoNothing({ target: featureFlags.key });
  }

  const mailFromDefault = process.env.MAIL_FROM_DEFAULT?.trim() || 'info@svarakshiya.com';

  const defaultPrefs = [
    {
      key: 'email_from_address',
      value: mailFromDefault,
      valueType: 'string' as const,
      description: 'Sender email address used for outbound transactional emails',
    },
    {
      key: 'email_from_name',
      value: BRAND_NAME,
      valueType: 'string' as const,
      description: 'Display name shown alongside the sender email address',
    },
    {
      key: 'workshop_kurti_price_inr',
      value: '199',
      valueType: 'number' as const,
      description: 'Public fee (INR) for the 3-Hour Live Kurti Pattern Making Masterclass',
    },
    {
      key: 'workshop_blouse_price_inr',
      value: '1999',
      valueType: 'number' as const,
      description: 'Public fee (INR) for the 2-Day Live Blouse Masterclass',
    },
    {
      key: 'registration_email_template_key',
      value: 'email_registration_welcome',
      valueType: 'template_key' as const,
      description: 'Template key sent when a new user registers',
    },
    {
      key: 'purchase_email_template_key',
      value: 'email_purchase_success',
      valueType: 'template_key' as const,
      description: 'Template key sent after successful course/masterclass payment',
    },
    {
      key: 'support_contact_email',
      value: mailFromDefault,
      valueType: 'string' as const,
      description: 'Support email linked in email footers',
    },
  ];
  for (const p of defaultPrefs) {
    await db.insert(appPreferences).values(p).onConflictDoNothing({ target: appPreferences.key });
  }

  // Whatever price is live now is the one to keep: an environment may have
  // had it changed in Admin Config, and seeding must not quietly undo that.
  const livePrices = await db
    .select({ key: appPreferences.key, value: appPreferences.value })
    .from(appPreferences);
  const priceByKey = new Map(livePrices.map((p) => [p.key, p.value]));

  for (const p of SEED_PROGRAMS) {
    const [existing] = await db
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.slug, p.slug), isNull(programs.deletedAt)))
      .limit(1);

    // Already there means Admin owns it now. Re-running must not reset a
    // price, a mode or a role someone set on purpose.
    if (existing) continue;

    const raw = Number(priceByKey.get(p.legacyPreferenceKey));
    const priceInr = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : p.priceInr;

    await db.insert(programs).values({
      slug: p.slug,
      title: p.title,
      kind: 'workshop',
      pricePaise: priceInr * 100,
      mrpPaise: p.mrpInr === null ? null : p.mrpInr * 100,
      registrationMode: p.registrationMode,
    });
    console.log(`Seeded programme "${p.slug}" at ₹${priceInr} (${p.registrationMode}).`);
  }

  // Ensure any users created before RBAC was seeded receive the default role
  const defaultRoleId = roleIdBySlug.get('default');
  if (defaultRoleId) {
    const usersWithRoles = await db
      .selectDistinct({ userId: userRoles.userId })
      .from(userRoles)
      .where(isNull(userRoles.deletedAt));
    const assignedIds = usersWithRoles.map((r) => r.userId);
    const rolelessUsers = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          isNull(users.deletedAt),
          ...(assignedIds.length > 0 ? [notInArray(users.id, assignedIds)] : []),
        ),
      );
    for (const u of rolelessUsers) {
      await db.insert(userRoles).values({ userId: u.id, roleId: defaultRoleId });
    }
  }

  console.log(
    'seedAllEnv completed: roles, permissions, role_permissions, api_permissions, and base users ready.',
  );
}

seedAllEnv()
  .catch((error) => {
    console.error('seedAllEnv failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
