import { and, eq, gt, isNull, or } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/index.js';
import {
  apiPermissions,
  permissions,
  refreshTokens,
  rolePermissions,
  roles,
  userRoles,
  users,
} from '../db/schema.js';
import { AppError } from './errors.js';
import { verifyAccessToken } from './jwt.js';

export interface AuthUserContext {
  userId: number;
  publicId: string;
  username: string;
  email: string;
  roles: { slug: string; name: string; rank: number }[];
  permissions: string[];
  maxRank: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUserContext;
  }
}

interface CachedRouteRule {
  isPublic: boolean;
  permissionKey: string | null;
}

let routeRuleCache: Map<string, CachedRouteRule> | null = null;

export function invalidateApiPermissionsCache(): void {
  routeRuleCache = null;
}

async function getRouteRuleMap(): Promise<Map<string, CachedRouteRule>> {
  if (routeRuleCache) {
    return routeRuleCache;
  }

  const rows = await db
    .select({
      method: apiPermissions.method,
      routePattern: apiPermissions.routePattern,
      isPublic: apiPermissions.isPublic,
      permissionKey: permissions.key,
    })
    .from(apiPermissions)
    .leftJoin(
      permissions,
      and(eq(apiPermissions.permissionId, permissions.id), isNull(permissions.deletedAt)),
    )
    .where(isNull(apiPermissions.deletedAt));

  const map = new Map<string, CachedRouteRule>();
  for (const row of rows) {
    map.set(`${row.method.toUpperCase()} ${row.routePattern}`, {
      isPublic: row.isPublic,
      permissionKey: row.permissionKey,
    });
  }

  routeRuleCache = map;
  return map;
}

export async function getUserAuthContext(publicId: string): Promise<AuthUserContext> {
  const [user] = await db
    .select({
      id: users.id,
      publicId: users.publicId,
      username: users.username,
      email: users.email,
      isActive: users.isActive,
    })
    .from(users)
    .where(and(eq(users.publicId, publicId), isNull(users.deletedAt)))
    .limit(1);

  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Account not found or deleted');
  }

  if (!user.isActive) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended');
  }

  const now = new Date();
  const roleRows = await db
    .select({
      roleId: roles.id,
      slug: roles.slug,
      name: roles.name,
      rank: roles.rank,
    })
    .from(userRoles)
    .innerJoin(roles, and(eq(userRoles.roleId, roles.id), isNull(roles.deletedAt)))
    .where(
      and(
        eq(userRoles.userId, user.id),
        isNull(userRoles.deletedAt),
        or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
      ),
    );

  const permRows =
    roleRows.length === 0
      ? []
      : await db
          .selectDistinct({ key: permissions.key })
          .from(rolePermissions)
          .innerJoin(
            permissions,
            and(eq(rolePermissions.permissionId, permissions.id), isNull(permissions.deletedAt)),
          )
          .innerJoin(userRoles, eq(rolePermissions.roleId, userRoles.roleId))
          .where(
            and(
              eq(userRoles.userId, user.id),
              isNull(rolePermissions.deletedAt),
              isNull(userRoles.deletedAt),
              or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
            ),
          );

  const maxRank = roleRows.reduce((max, r) => Math.max(max, r.rank), 0);

  return {
    userId: user.id,
    publicId: user.publicId,
    username: user.username,
    email: user.email,
    roles: roleRows.map((r) => ({ slug: r.slug, name: r.name, rank: r.rank })),
    permissions: permRows.map((p) => p.key),
    maxRank,
  };
}

export async function authenticateToken(token: string): Promise<AuthUserContext> {
  let payload;
  try {
    payload = await verifyAccessToken(token);
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is invalid or expired');
  }

  if (payload.sid !== undefined) {
    const [sessionRow] = await db
      .select({
        revokedAt: refreshTokens.revokedAt,
        expiresAt: refreshTokens.expiresAt,
      })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.id, payload.sid), isNull(refreshTokens.deletedAt)))
      .limit(1);

    if (sessionRow?.revokedAt) {
      // Deliberately ended: another device signed in, or someone logged out.
      throw new AppError(
        401,
        'SESSION_REVOKED',
        'You have been signed out because this account signed in on another device',
      );
    }

    // Missing or past its date. A refresh token lives 7 days, so this is what
    // anyone who has been away for a week hits, and it is not a revocation.
    if (!sessionRow || sessionRow.expiresAt <= new Date()) {
      throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
    }
  }

  return getUserAuthContext(payload.sub);
}

export async function authenticateRequest(request: FastifyRequest): Promise<AuthUserContext> {
  if (request.authUser) {
    return request.authUser;
  }

  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
  }

  const token = header.slice('Bearer '.length).trim();
  const context = await authenticateToken(token);
  request.authUser = context;
  return context;
}

export async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  await authenticateRequest(request);
}

export function requirePermission(permissionKey: string) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const user = await authenticateRequest(request);
    if (!user.permissions.includes(permissionKey)) {
      throw new AppError(403, 'FORBIDDEN', `Missing required permission: ${permissionKey}`);
    }
  };
}

/**
 * Global route-level RBAC gatekeeper backed by `api_permissions`.
 * If a route is registered in `api_permissions` and not `is_public`, verifies JWT + permission key.
 */
export async function apiPermissionGuard(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const routePattern = request.routeOptions.url;
  if (!routePattern) {
    return;
  }

  const ruleMap = await getRouteRuleMap();
  const rule = ruleMap.get(`${request.method.toUpperCase()} ${routePattern}`);
  if (!rule || rule.isPublic) {
    return;
  }

  const user = await authenticateRequest(request);
  if (rule.permissionKey && !user.permissions.includes(rule.permissionKey)) {
    throw new AppError(403, 'FORBIDDEN', `Access denied for ${request.method} ${routePattern}`);
  }
}
