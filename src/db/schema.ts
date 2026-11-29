import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
};

export const users = pgTable(
  'users',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    username: text('username').notNull(),
    email: text('email').notNull(),
    phone: text('phone'),
    passwordHash: text('password_hash'),
    isActive: boolean('is_active').default(true).notNull(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('users_email_active_idx')
      .on(table.email)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('users_username_active_idx')
      .on(table.username)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('users_phone_active_idx')
      .on(table.phone)
      .where(sql`${table.phone} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
);

export const userProfiles = pgTable('user_profiles', {
  userId: bigint('user_id', { mode: 'number' })
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  avatarUrl: text('avatar_url'),
  headline: text('headline'),
  bio: text('bio'),
  location: text('location'),
  socialLinks: jsonb('social_links').$type<Record<string, string>>(),
  isPublic: boolean('is_public').default(true).notNull(),
  ...timestamps,
});

export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('oauth_provider_account_active_idx')
      .on(table.provider, table.providerAccountId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('oauth_accounts_user_id_idx').on(table.userId),
  ],
);

export const roles = pgTable(
  'roles',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    rank: integer('rank').default(0).notNull(),
    isSystem: boolean('is_system').default(false).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('roles_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const permissions = pgTable(
  'permissions',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    key: text('key').notNull(),
    module: text('module').notNull(),
    description: text('description'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('permissions_key_active_idx')
      .on(table.key)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionId: bigint('permission_id', { mode: 'number' })
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (table) => [primaryKey({ columns: [table.roleId, table.permissionId] })],
);

export const userRoles = pgTable(
  'user_roles',
  {
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [primaryKey({ columns: [table.userId, table.roleId] })],
);

export const apiPermissions = pgTable(
  'api_permissions',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    method: text('method').notNull(),
    routePattern: text('route_pattern').notNull(),
    permissionId: bigint('permission_id', { mode: 'number' }).references(() => permissions.id, {
      onDelete: 'set null',
    }),
    isPublic: boolean('is_public').default(false).notNull(),
    description: text('description'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('api_permissions_method_route_active_idx')
      .on(table.method, table.routePattern)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    deviceInfo: text('device_info'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index('refresh_tokens_user_id_idx').on(table.userId)],
);
