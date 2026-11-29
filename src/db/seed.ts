import { and, eq, isNull } from 'drizzle-orm';
import { db, pool } from './index.js';
import { apiPermissions, permissions, rolePermissions, roles } from './schema.js';

const SEED_ROLES = [
  { slug: 'bronze', name: 'Bronze Member', rank: 10, isSystem: true },
  { slug: 'silver', name: 'Silver Member', rank: 20, isSystem: true },
  { slug: 'gold', name: 'Gold Member', rank: 30, isSystem: true },
  { slug: 'platinum', name: 'Platinum Member', rank: 40, isSystem: true },
  { slug: 'diamond', name: 'Diamond Member', rank: 50, isSystem: true },
  { slug: 'moderator', name: 'Moderator', rank: 80, isSystem: true },
  { slug: 'admin', name: 'Admin', rank: 100, isSystem: true },
] as const;

const SEED_PERMISSIONS = [
  { key: 'auth:me', module: 'auth', description: 'Read own user profile and permissions' },
  { key: 'courses:read', module: 'courses', description: 'Browse & view accessible courses' },
  { key: 'courses:write', module: 'courses', description: 'Create and edit courses/lessons' },
  { key: 'community:read', module: 'community', description: 'View accessible community channels' },
  { key: 'community:post', module: 'community', description: 'Create posts and comments' },
  { key: 'community:moderate', module: 'community', description: 'Pin, hide, or moderate posts' },
  { key: 'users:manage', module: 'admin', description: 'Manage users, enrollments, and roles' },
  { key: 'rbac:manage', module: 'admin', description: 'Manage roles, permissions, and API rules' },
] as const;

const ROLE_PERMISSION_MAP: Record<string, string[]> = {
  bronze: ['auth:me', 'courses:read', 'community:read', 'community:post'],
  silver: ['auth:me', 'courses:read', 'community:read', 'community:post'],
  gold: ['auth:me', 'courses:read', 'community:read', 'community:post'],
  platinum: ['auth:me', 'courses:read', 'community:read', 'community:post'],
  diamond: ['auth:me', 'courses:read', 'community:read', 'community:post'],
  moderator: ['auth:me', 'courses:read', 'community:read', 'community:post', 'community:moderate'],
  admin: SEED_PERMISSIONS.map((p) => p.key),
};

const SEED_API_PERMISSIONS = [
  { method: 'GET', routePattern: '/health', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/register', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/login', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google/link', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/refresh', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/logout', isPublic: true, permissionKey: null },
  { method: 'GET', routePattern: '/api/v1/auth/me', isPublic: false, permissionKey: 'auth:me' },
] as const;

async function seed(): Promise<void> {
  const roleIdBySlug = new Map<string, number>();
  for (const r of SEED_ROLES) {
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
  for (const p of SEED_PERMISSIONS) {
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

  for (const [roleSlug, permKeys] of Object.entries(ROLE_PERMISSION_MAP)) {
    const roleId = roleIdBySlug.get(roleSlug);
    if (!roleId) continue;

    for (const key of permKeys) {
      const permissionId = permIdByKey.get(key);
      if (!permissionId) continue;

      await db.insert(rolePermissions).values({ roleId, permissionId }).onConflictDoNothing();
    }
  }

  for (const rule of SEED_API_PERMISSIONS) {
    const permissionId = rule.permissionKey ? (permIdByKey.get(rule.permissionKey) ?? null) : null;
    const [existing] = await db
      .select({ id: apiPermissions.id })
      .from(apiPermissions)
      .where(
        and(
          eq(apiPermissions.method, rule.method),
          eq(apiPermissions.routePattern, rule.routePattern),
          isNull(apiPermissions.deletedAt),
        ),
      )
      .limit(1);

    if (!existing) {
      await db.insert(apiPermissions).values({
        method: rule.method,
        routePattern: rule.routePattern,
        isPublic: rule.isPublic,
        permissionId,
      });
    }
  }

  console.log('Seed completed: roles, permissions, role_permissions, and api_permissions ready.');
}

seed()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
