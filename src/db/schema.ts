import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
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
    // Null on every account that existed before signup OTP, which is why the
    // login gate asks whether a verification row exists rather than reading
    // this column on its own: nobody is locked out retroactively.
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    /**
     * Consecutive failed password attempts; reset to 0 on any success.
     * Drives the lockout window below.
     */
    failedLoginAttempts: integer('failed_login_attempts').default(0).notNull(),
    /**
     * Locked until this moment, then automatically free again.
     *
     * Deliberately NOT is_active: a permanent flag flipped by failed logins
     * means anyone who knows an address can suspend that account for good,
     * which turns the defence into the attack. is_active stays a manual
     * decision by staff.
     */
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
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
  dateOfBirth: date('date_of_birth'),
  age: integer('age'),
  gender: text('gender'),
  city: text('city'),
  state: text('state'),
  country: text('country'),
  socialLinks: jsonb('social_links').$type<Record<string, string>>(),
  /**
   * Denormalised display tier, recomputed when roles change. COSMETIC ONLY —
   * no access check may read this, so drift past an expiry is harmless.
   */
  tierTag: text('tier_tag'),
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
    /**
     * Legacy tier ladder. Access control NEVER reads this; the only remaining
     * reader is tier-tag ordering for display. See ACCESS_MODEL_PLAN.md.
     */
    rank: integer('rank').default(0).notNull(),
    /** 'staff' | 'tier' | 'course' — keeps admin/support, Bronze/Silver and per-course roles apart. */
    kind: text('kind').default('tier').notNull(),
    /** Display tier shown for anyone holding this role, e.g. 'bronze'. Never an access gate. */
    tag: text('tag'),
    /** For kind='course': the course this role was created for. Access still goes through courseRoles. */
    courseId: bigint('course_id', { mode: 'number' }).references(() => courses.id, {
      onDelete: 'cascade',
    }),
    isSystem: boolean('is_system').default(false).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('roles_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('roles_course_own_active_idx')
      .on(table.courseId)
      .where(sql`${table.kind} = 'course' AND ${table.deletedAt} IS NULL`),
    index('roles_kind_idx').on(table.kind),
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
    /** The order that paid for this grant, when it came from a purchase. */
    grantedByOrderId: bigint('granted_by_order_id', { mode: 'number' }).references(
      () => paymentOrders.id,
      { onDelete: 'set null' },
    ),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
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

/**
 * One row per signup that was asked to confirm its email address.
 *
 * The row surviving after use is deliberate: its presence is what marks an
 * account as having been created while signup OTP was on, so accounts made
 * before the feature keep signing in untouched.
 */
/**
 * One-time codes, whatever carries them.
 *
 * The channel is a column rather than part of the table name: the same code,
 * the same expiry and the same abuse limits apply whether it goes by email,
 * SMS or anything added later, and only delivery differs. This is the shape
 * Twilio Verify uses for the same reason.
 *
 * `purpose` keeps one table serving signup, password reset and whatever comes
 * next, instead of a near-identical table per flow.
 */
export const authVerifications = pgTable(
  'auth_verifications',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** What the code is for: 'signup', later 'password_reset', 'login', ... */
    purpose: text('purpose').default('signup').notNull(),
    /** How it was sent: 'email', later 'sms', 'whatsapp', ... */
    channel: text('channel').default('email').notNull(),
    /**
     * Where it was sent — an address, a number, whatever the channel takes.
     * Recorded rather than looked up, because the destination at the time is
     * what matters: a code sent to an old address must not be confirmable by
     * someone who has since changed it.
     */
    destination: text('destination').notNull(),
    /** The code is never stored: a leaked table cannot be replayed. */
    codeHash: text('code_hash').notNull(),
    /**
     * The same code in plain text, written only outside production so an
     * environment with no mailbox can read it back. Never used to verify —
     * `code_hash` is the only thing compared — so there is no second way in.
     */
    devCode: text('dev_code'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** When the right code was entered. Null while still outstanding. */
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** Wrong guesses against the current code; the code is burned at the cap. */
    attempts: integer('attempts').default(0).notNull(),
    /** Codes issued for this verification, counting the first. Caps delivery cost. */
    sendCount: integer('send_count').default(1).notNull(),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestamps,
  },
  (table) => [
    index('auth_verifications_user_idx').on(table.userId),
    index('auth_verifications_expires_idx').on(table.expiresAt),
    // One outstanding code per person per purpose. Confirmed rows stay, which
    // is what marks an account as created under verification.
    uniqueIndex('auth_verifications_pending_uq')
      .on(table.userId, table.purpose)
      .where(sql`${table.verifiedAt} IS NULL AND ${table.deletedAt} IS NULL`),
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
    /**
     * Why it was revoked, which is what makes reuse detection safe to act on.
     *
     * Replaying a token revoked by 'rotated' means two parties hold the same
     * token — the signal that one was stolen. Replaying one revoked by
     * 'device_limit' or 'logout' is just a device that was signed out and has
     * not noticed. Without this column the two are indistinguishable, and
     * revoking every session on the second case would log people out of the
     * device they are actually using.
     */
    revokedReason: text('revoked_reason').$type<
      'rotated' | 'device_limit' | 'logout' | 'reuse_detected'
    >(),
    ...timestamps,
  },
  (table) => [index('refresh_tokens_user_id_idx').on(table.userId)],
);

export interface CourseMetadata {
  badge?: string;
  structure: string;
  duration: string;
  program: string;
  cta: string;
  action: 'masterclass' | 'bonus' | 'continue' | 'start' | 'unlock';
  art: 'kurti' | 'vault' | 'blouse' | 'sleeve' | 'tape' | 'boutique' | 'collar' | 'custom';
  customArtUrl?: string;
  isNew?: boolean;
  price?: string;
  mentor?: string;
  accessDurationDays?: number;
  update?: { tag?: string; text: string };
}

export const courses = pgTable(
  'courses',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    minRoleRank: integer('min_role_rank').default(10).notNull(),
    status: text('status').default('published').notNull(),
    metadata: jsonb('metadata').$type<CourseMetadata>(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('courses_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    index('courses_min_role_rank_idx').on(table.minRoleRank),
  ],
);

export const modules = pgTable(
  'modules',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    courseId: bigint('course_id', { mode: 'number' })
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    position: integer('position').default(0).notNull(),
    unlockAfterDays: integer('unlock_after_days').default(0).notNull(),
    ...timestamps,
  },
  (table) => [index('modules_course_id_idx').on(table.courseId)],
);

export const lessons = pgTable(
  'lessons',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    moduleId: bigint('module_id', { mode: 'number' })
      .notNull()
      .references(() => modules.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    durationSeconds: integer('duration_seconds').default(0).notNull(),
    practicePrompt: text('practice_prompt'),
    videoProviderId: text('video_provider_id'),
    attachmentKey: text('attachment_key'),
    isFreePreview: boolean('is_free_preview').default(false).notNull(),
    position: integer('position').default(0).notNull(),
    ...timestamps,
  },
  (table) => [index('lessons_module_id_idx').on(table.moduleId)],
);

export const lessonProgress = pgTable(
  'lesson_progress',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: bigint('lesson_id', { mode: 'number' })
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    watchedSeconds: integer('watched_seconds').default(0).notNull(),
    watchedRanges: jsonb('watched_ranges').$type<[number, number][]>().default([]).notNull(),
    lastPositionSeconds: integer('last_position_seconds').default(0).notNull(),
    isCompleted: boolean('is_completed').default(false).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('lesson_progress_user_lesson_active_idx')
      .on(table.userId, table.lessonId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export interface ChannelPolicyConfig {
  posting: {
    allowLearnerPosts: boolean;
    requireTitle: boolean;
    requireDescription: boolean;
    minDescriptionLength?: number;
    mediaRule:
      'none' | 'optional' | 'photo_only' | 'photo_required' | 'video_required' | 'media_required';
    maxAttachments: number;
  };
  reactions: {
    allowLikes: boolean;
    allowComments: boolean;
    showLikeCount: boolean;
    showCommentCount: boolean;
    childOverridable: boolean;
  };
}

export interface PostPolicyConfig {
  allowLikes?: boolean;
  allowComments?: boolean;
  showLikeCount?: boolean;
  showCommentCount?: boolean;
}

export type PolicyConfig = ChannelPolicyConfig | PostPolicyConfig;

export const attachments = pgTable(
  'attachments',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    targetType: text('target_type'),
    targetId: bigint('target_id', { mode: 'number' }),
    title: text('title'),
    position: integer('position').default(0).notNull(),
    bucket: text('bucket').notNull(),
    objectKey: text('object_key').notNull(),
    fileName: text('file_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    uploadedBy: bigint('uploaded_by', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    ...timestamps,
  },
  (table) => [index('attachments_target_idx').on(table.targetType, table.targetId)],
);

export const enrollments = pgTable(
  'enrollments',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseId: bigint('course_id', { mode: 'number' })
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    status: text('status').default('active').notNull(),
    progressPercent: integer('progress_percent').default(0).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('enrollments_user_course_active_idx')
      .on(table.userId, table.courseId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const sections = pgTable(
  'sections',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    courseId: bigint('course_id', { mode: 'number' }).references(() => courses.id, {
      onDelete: 'set null',
    }),
    readPermissionId: bigint('read_permission_id', { mode: 'number' }).references(
      () => permissions.id,
      { onDelete: 'set null' },
    ),
    minRoleRank: integer('min_role_rank').default(10).notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    tag: text('tag'),
    hasNew: boolean('has_new').default(false).notNull(),
    visibility: text('visibility').default('rank').notNull(),
    position: integer('position').default(0).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('sections_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    index('sections_min_role_rank_idx').on(table.minRoleRank),
  ],
);

export const policies = pgTable(
  'policies',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').default('').notNull(),
    policyType: text('policy_type').notNull(),
    config: jsonb('config').$type<PolicyConfig>().notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('policies_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    index('policies_type_idx').on(table.policyType),
  ],
);

export const channels = pgTable(
  'channels',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    sectionId: bigint('section_id', { mode: 'number' })
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    courseId: bigint('course_id', { mode: 'number' }).references(() => courses.id, {
      onDelete: 'set null',
    }),
    policyId: bigint('policy_id', { mode: 'number' }).references(() => policies.id, {
      onDelete: 'set null',
    }),
    minRoleRank: integer('min_role_rank').default(10).notNull(),
    minWriteRoleRank: integer('min_write_role_rank').default(10).notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').default('').notNull(),
    position: integer('position').default(0).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('channels_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    index('channels_section_id_idx').on(table.sectionId),
  ],
);

export const posts = pgTable(
  'posts',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    channelId: bigint('channel_id', { mode: 'number' })
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    authorId: bigint('author_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    policyId: bigint('policy_id', { mode: 'number' }).references(() => policies.id, {
      onDelete: 'set null',
    }),
    postType: text('post_type').default('discussion').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    topicTag: text('topic_tag'),
    isPinned: boolean('is_pinned').default(false).notNull(),
    likesCount: integer('likes_count').default(0).notNull(),
    commentsCount: integer('comments_count').default(0).notNull(),
    ...timestamps,
  },
  (table) => [index('posts_channel_id_idx').on(table.channelId)],
);

export const channelPosts = pgTable(
  'channel_posts',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    channelId: bigint('channel_id', { mode: 'number' })
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    postId: bigint('post_id', { mode: 'number' })
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    isPinned: boolean('is_pinned').default(false).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('channel_posts_channel_post_active_idx')
      .on(table.channelId, table.postId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('channel_posts_post_id_idx').on(table.postId),
  ],
);

export const comments = pgTable(
  'comments',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    authorId: bigint('author_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(),
    targetId: bigint('target_id', { mode: 'number' }).notNull(),
    commentType: text('comment_type').default('comment').notNull(),
    body: text('body').notNull(),
    likesCount: integer('likes_count').default(0).notNull(),
    ...timestamps,
  },
  (table) => [index('comments_target_idx').on(table.targetType, table.targetId)],
);

export const likes = pgTable(
  'likes',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(),
    targetId: bigint('target_id', { mode: 'number' }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('likes_user_target_active_idx')
      .on(table.userId, table.targetType, table.targetId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('likes_target_idx').on(table.targetType, table.targetId),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    kind: text('kind').default('direct').notNull(),
    title: text('title'),
    courseId: bigint('course_id', { mode: 'number' }).references(() => courses.id, {
      onDelete: 'set null',
    }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    lastMessagePreview: text('last_message_preview'),
    ...timestamps,
  },
  (table) => [index('conversations_last_message_at_idx').on(table.lastMessageAt)],
);

export const conversationParticipants = pgTable(
  'conversation_participants',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    conversationId: bigint('conversation_id', { mode: 'number' })
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('conversation_participants_conv_user_active_idx')
      .on(table.conversationId, table.userId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('conversation_participants_user_id_idx').on(table.userId),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    conversationId: bigint('conversation_id', { mode: 'number' })
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    senderId: bigint('sender_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    ...timestamps,
  },
  (table) => [index('messages_conversation_created_idx').on(table.conversationId, table.createdAt)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body'),
    linkPath: text('link_path'),
    isRead: boolean('is_read').default(false).notNull(),
    ...timestamps,
  },
  (table) => [
    index('notifications_user_read_created_idx').on(table.userId, table.isRead, table.createdAt),
  ],
);

export const templates = pgTable(
  'templates',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    channel: text('channel').$type<'email' | 'sms' | 'whatsapp'>().default('email').notNull(),
    subject: text('subject'),
    bodyHtml: text('body_html'),
    bodyText: text('body_text').notNull(),
    externalTemplateId: text('external_template_id'),
    variables: jsonb('variables').$type<string[]>().default([]).notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    updatedBy: bigint('updated_by', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('templates_key_active_idx')
      .on(table.key)
      .where(sql`${table.deletedAt} IS NULL`),
    index('templates_channel_active_idx').on(table.channel, table.isActive),
  ],
);

export const featureFlags = pgTable('feature_flags', {
  id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value').notNull(),
  valueType: text('value_type')
    .$type<'boolean' | 'string' | 'number' | 'json'>()
    .default('boolean')
    .notNull(),
  description: text('description'),
  updatedBy: bigint('updated_by', { mode: 'number' }).references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const appPreferences = pgTable('app_preferences', {
  id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value').notNull(),
  valueType: text('value_type')
    .$type<'string' | 'number' | 'boolean' | 'json' | 'template_key'>()
    .default('string')
    .notNull(),
  description: text('description'),
  updatedBy: bigint('updated_by', { mode: 'number' }).references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Somebody who asked to be told about a programme, not somebody who bought one.
 *
 * Deliberately NOT a row in `users`. Registration rejects an address that
 * already has an account (409 EMAIL_EXISTS) and offers no way to claim a
 * passwordless one, and email/username/phone all carry unique indexes — so
 * minting an account here would permanently lock the person out of enrolling
 * later, which is exactly the person most likely to want to.
 *
 * `userId` is filled in when the address already belongs to an account, so an
 * existing learner asking about a new masterclass is still attributed to them.
 * It stays null for everyone else until they sign up of their own accord.
 */
export const programInterests = pgTable(
  'program_interests',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    program: text('program').notNull(),
    programTitle: text('program_title').notNull(),
    fullName: text('full_name').notNull(),
    email: text('email').notNull(),
    whatsapp: text('whatsapp').notNull(),
    skillLevel: text('skill_level'),
    /** The account this address belongs to, when it already has one. */
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id),
    /** Which page the person came from, for judging where demand is coming from. */
    source: text('source'),
    /** Set by staff once this person has actually been followed up with. */
    contactedAt: timestamp('contacted_at', { withTimezone: true }),
    notes: text('notes'),
    ...timestamps,
  },
  (table) => [
    index('program_interests_program_idx').on(table.program),
    index('program_interests_email_idx').on(table.email),
    index('program_interests_user_idx').on(table.userId),
    // One standing interest per person per programme: submitting again updates
    // the details rather than leaving two rows to mail twice.
    uniqueIndex('program_interests_program_email_active_idx')
      .on(table.program, table.email)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const workshopRegistrations = pgTable(
  'workshop_registrations',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    program: text('program').notNull(),
    programTitle: text('program_title').notNull(),
    fullName: text('full_name').notNull(),
    email: text('email').notNull(),
    whatsapp: text('whatsapp').notNull(),
    skillLevel: text('skill_level').notNull(),
    amountInr: integer('amount_inr').notNull(),
    razorpayOrderId: text('razorpay_order_id'),
    razorpayPaymentId: text('razorpay_payment_id'),
    status: text('status').default('pending').notNull(),
    /**
     * The account this registration granted access to, once it paid. Null
     * while unpaid, and null for a paid row whose grant has not run yet.
     */
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    passId: text('pass_id'),
    failureReason: text('failure_reason'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index('workshop_registrations_email_idx').on(table.email),
    index('workshop_registrations_order_idx').on(table.razorpayOrderId),
    index('workshop_registrations_status_idx').on(table.status),
  ],
);

export const paymentAuditLog = pgTable(
  'payment_audit_log',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    registrationId: bigint('registration_id', { mode: 'number' }).references(
      () => workshopRegistrations.id,
      { onDelete: 'set null' },
    ),
    source: text('source').default('razor_payment').notNull(),
    action: text('action').notNull(),
    razorpayOrderId: text('razorpay_order_id'),
    razorpayPaymentId: text('razorpay_payment_id'),
    httpStatus: integer('http_status'),
    requestJson: jsonb('request_json').$type<Record<string, unknown> | null>(),
    responseJson: jsonb('response_json').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('payment_audit_log_source_action_idx').on(table.source, table.action),
    index('payment_audit_log_order_idx').on(table.razorpayOrderId),
    index('payment_audit_log_reg_idx').on(table.registrationId),
    index('payment_audit_log_user_idx').on(table.userId),
  ],
);

/* ------------------------------------------------------------------------- *
 * Access model (ACCESS_MODEL_PLAN.md)
 *
 * A user reaches a course, section or channel by HOLDING one of the roles
 * listed against it. No rank is compared anywhere.
 * ------------------------------------------------------------------------- */

export const courseRoles = pgTable(
  'course_roles',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    courseId: bigint('course_id', { mode: 'number' })
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('course_roles_course_role_active_idx')
      .on(table.courseId, table.roleId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('course_roles_role_idx').on(table.roleId),
  ],
);

export const sectionRoles = pgTable(
  'section_roles',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    sectionId: bigint('section_id', { mode: 'number' })
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('section_roles_section_role_active_idx')
      .on(table.sectionId, table.roleId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('section_roles_role_idx').on(table.roleId),
  ],
);

export const channelRoles = pgTable(
  'channel_roles',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    channelId: bigint('channel_id', { mode: 'number' })
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    /** 'read' | 'write' */
    access: text('access').notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('channel_roles_channel_role_access_active_idx')
      .on(table.channelId, table.roleId, table.access)
      .where(sql`${table.deletedAt} IS NULL`),
    index('channel_roles_role_idx').on(table.roleId),
  ],
);

/* ------------------------------------------------------------------------- *
 * Commerce: what is sold, what was ordered, what money moved
 * ------------------------------------------------------------------------- */

export const programs = pgTable(
  'programs',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    /** 'workshop' | 'course' | 'bundle' | 'subscription' */
    kind: text('kind').notNull(),
    pricePaise: integer('price_paise').notNull(),
    /** Strikethrough / "was" price, display only. */
    mrpPaise: integer('mrp_paise'),
    currency: text('currency').default('INR').notNull(),
    /**
     * 'open': the page takes payment. 'closed': it collects interest instead.
     * Distinct from is_active, which decides whether the offering exists at
     * all - a closed programme is still shown, still priced, still wanted.
     */
    registrationMode: text('registration_mode').default('closed').notNull(),
    /** Prefix for the pass issued on payment, e.g. SVK in SVK-1006. */
    passPrefix: text('pass_prefix').default('SVK').notNull(),
    /** NULL = lifetime access. */
    accessDurationDays: integer('access_duration_days'),
    isActive: boolean('is_active').default(true).notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('programs_slug_active_idx')
      .on(table.slug)
      .where(sql`${table.deletedAt} IS NULL`),
    index('programs_kind_active_idx').on(table.kind, table.isActive),
  ],
);

/**
 * What a purchase grants. Roles are the ONLY grant — course access follows from
 * courseRoles. There is deliberately no program_courses table: two paths to the
 * same answer is how access models rot.
 */
export const programRoles = pgTable(
  'program_roles',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    programId: bigint('program_id', { mode: 'number' })
      .notNull()
      .references(() => programs.id, { onDelete: 'cascade' }),
    roleId: bigint('role_id', { mode: 'number' })
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
    /** NULL = inherit programs.access_duration_days. */
    durationDays: integer('duration_days'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('program_roles_program_role_active_idx')
      .on(table.programId, table.roleId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const paymentOrders = pgTable(
  'payment_orders',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    programId: bigint('program_id', { mode: 'number' })
      .notNull()
      .references(() => programs.id, { onDelete: 'restrict' }),
    /** NULL for guest checkout until the buyer is onboarded. */
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    buyerName: text('buyer_name').notNull(),
    buyerEmail: text('buyer_email').notNull(),
    buyerPhone: text('buyer_phone'),
    amountPaise: integer('amount_paise').notNull(),
    currency: text('currency').default('INR').notNull(),
    gateway: text('gateway').default('razorpay').notNull(),
    gatewayOrderId: text('gateway_order_id').notNull(),
    gatewayPaymentId: text('gateway_payment_id'),
    /** 'pending' | 'paid' | 'failed' | 'expired' | 'refunded' */
    status: text('status').default('pending').notNull(),
    receipt: text('receipt').notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('payment_orders_gateway_order_idx').on(table.gateway, table.gatewayOrderId),
    index('payment_orders_user_status_idx').on(table.userId, table.status),
    index('payment_orders_email_idx').on(table.buyerEmail),
  ],
);

/**
 * Append-only. Never UPDATE, never soft-delete: a correction is a new row.
 * Deliberately has no updatedAt/deletedAt for that reason.
 */
export const paymentLedger = pgTable(
  'payment_ledger',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull().unique(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .references(() => paymentOrders.id, { onDelete: 'restrict' }),
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    /** 'charge' | 'refund' | 'adjustment' */
    entryType: text('entry_type').notNull(),
    /** Positive for a charge, negative for a refund. */
    amountPaise: integer('amount_paise').notNull(),
    gatewayPaymentId: text('gateway_payment_id'),
    gatewayRefundId: text('gateway_refund_id'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('payment_ledger_order_idx').on(table.orderId),
    index('payment_ledger_user_idx').on(table.userId),
  ],
);
