import { and, eq, isNull } from 'drizzle-orm';
import { db, pool } from './seedDb.js';
import {
  apiPermissions,
  channels,
  courses,
  lessons,
  modules,
  permissions,
  policies,
  rolePermissions,
  roles,
  sections,
  type ChannelPolicyConfig,
  type CourseMetadata,
  type PostPolicyConfig,
} from './schema.js';

const PREVIEW_ROLES = [
  { slug: 'bronze', name: 'Bronze Member', rank: 10, isSystem: true },
  { slug: 'silver', name: 'Silver Member', rank: 20, isSystem: true },
  { slug: 'gold', name: 'Gold Member', rank: 30, isSystem: true },
  { slug: 'platinum', name: 'Platinum Member', rank: 40, isSystem: true },
  { slug: 'diamond', name: 'Diamond Member', rank: 50, isSystem: true },
  { slug: 'admin', name: 'Admin / Mentor', rank: 100, isSystem: true },
] as const;

const PREVIEW_PERMISSIONS = [
  {
    key: 'courses:read',
    module: 'courses',
    description: 'Browse and view courses within role rank',
  },
  {
    key: 'community:read',
    module: 'community',
    description: 'Read community sections, channels, and posts',
  },
  {
    key: 'community:write',
    module: 'community',
    description: 'Create community posts, comments, likes, and DMs',
  },
  { key: 'admin:access', module: 'admin', description: 'Access admin management APIs' },
] as const;

const PREVIEW_API_PERMISSIONS = [
  { method: 'GET', routePattern: '/health', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/register', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/login', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/google/link', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/refresh', isPublic: true, permissionKey: null },
  { method: 'POST', routePattern: '/api/v1/auth/logout', isPublic: true, permissionKey: null },
  { method: 'GET', routePattern: '/api/v1/auth/me', isPublic: false, permissionKey: null },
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
    method: 'POST',
    routePattern: '/api/v1/courses/:courseId/lessons/:lessonId/progress',
    isPublic: false,
    permissionKey: 'courses:read',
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
] as const;

// Minimal 1-per-case course set for Preview verification (no bloat)
const PREVIEW_COURSES: {
  slug: string;
  title: string;
  minRoleRank: number;
  metadata: CourseMetadata;
  modules: string[];
}[] = [
  {
    slug: 'kurti-pattern-masterclass',
    title: 'Kurti Pattern Making Masterclass (Live Zoom — 10 Dec 2026)',
    minRoleRank: 10,
    metadata: {
      badge: 'BRONZE+ • LIVE 10 DEC 2026',
      structure: '2 modules • 3-Hour Live Session',
      duration: '1 - 3 hours (Live Masterclass)',
      program: 'Live Masterclasses (Zoom)',
      art: 'kurti',
      action: 'masterclass',
      cta: 'View Session Details',
      mentor: 'Saranya Rambhilash',
      price: '₹99',
      update: { tag: 'LIVE', text: 'Live Zoom Session • ₹99 Masterclass Offer' },
    },
    modules: ['Body Measurement & Ease Rules', 'Front & Back Kurti Sloper Drafting'],
  },
  {
    slug: 'masterclass-bonus-vault',
    title: 'Masterclass Special Bonus Vault (Worth ₹6,995)',
    minRoleRank: 10,
    metadata: {
      badge: 'BRONZE+ • 5 PRINTABLE GUIDES',
      structure: '5 printable reference guides',
      duration: '≤ 30 minutes (Quick Reference)',
      program: 'Masterclass Bonus Vault (₹6,995 Value)',
      art: 'vault',
      action: 'bonus',
      cta: 'Preview 5 Bonuses',
      mentor: 'Saranya Rambhilash',
    },
    modules: ['Complete Body Measurement Guide'],
  },
  {
    slug: 'essential-drafting-basics',
    title: 'Essential Pattern Drafting & Fit Foundations',
    minRoleRank: 10,
    metadata: {
      badge: 'BRONZE+ • FOUNDATION',
      structure: '2 sections • 2 lectures',
      duration: '30 mins - 1 hour',
      program: 'Pattern Drafting Foundation Bundle [Demo]',
      art: 'tape',
      action: 'start',
      cta: 'Start Learning',
      mentor: 'Saranya Rambhilash',
    },
    modules: ['Tools & Grainline Setup', 'Neckline & Armhole Shaping'],
  },
  {
    slug: 'princess-cut-blouse-drafting',
    title: 'Princess Cut & Katori Blouse Drafting',
    minRoleRank: 20,
    metadata: {
      badge: 'SILVER+ • LOCKED PREVIEW',
      structure: '2 sections • 2 lectures',
      duration: '3 - 6 hours',
      program: 'Pattern Drafting Foundation Bundle [Demo]',
      art: 'blouse',
      action: 'unlock',
      cta: 'Unlock Course',
      mentor: 'Saranya Rambhilash',
    },
    modules: ['Dart Manipulation & Bust Apex', 'Princess Seam Contouring'],
  },
];

const PREVIEW_POLICIES: {
  slug: string;
  name: string;
  description: string;
  policyType: 'channel' | 'post';
  config: ChannelPolicyConfig | PostPolicyConfig;
}[] = [
  {
    slug: 'intro-channel-policy',
    name: 'Open Discussion & Introductions',
    description: 'Learners can post text and optional media with full reactions.',
    policyType: 'channel',
    config: {
      posting: {
        allowLearnerPosts: true,
        requireTitle: false,
        requireDescription: true,
        minDescriptionLength: 2,
        mediaRule: 'optional',
        maxAttachments: 4,
      },
      reactions: {
        allowLikes: true,
        allowComments: true,
        showLikeCount: true,
        showCommentCount: true,
        childOverridable: true,
      },
    },
  },
  {
    slug: 'photo-story-policy',
    name: 'Photos + Story Required',
    description: 'Requires at least one photo and a detailed story/fit description.',
    policyType: 'channel',
    config: {
      posting: {
        allowLearnerPosts: true,
        requireTitle: false,
        requireDescription: true,
        minDescriptionLength: 20,
        mediaRule: 'photo_required',
        maxAttachments: 5,
      },
      reactions: {
        allowLikes: true,
        allowComments: true,
        showLikeCount: true,
        showCommentCount: true,
        childOverridable: true,
      },
    },
  },
  {
    slug: 'announcements-readonly',
    name: 'Admin Announcements (Read-Only Posts)',
    description: 'Only admins/mentors can create posts; reactions strictly follow channel.',
    policyType: 'channel',
    config: {
      posting: {
        allowLearnerPosts: false,
        requireTitle: true,
        requireDescription: true,
        mediaRule: 'optional',
        maxAttachments: 4,
      },
      reactions: {
        allowLikes: true,
        allowComments: true,
        showLikeCount: true,
        showCommentCount: false,
        childOverridable: false,
      },
    },
  },
  {
    slug: 'post-no-comments',
    name: 'Disable Comments on Post',
    description: 'Post-level override disabling replies while keeping likes active.',
    policyType: 'post',
    config: { allowComments: false },
  },
  {
    slug: 'post-hide-counts',
    name: 'Hide Reaction & Comment Counts',
    description: 'Post-level override hiding like and comment counts.',
    policyType: 'post',
    config: { showLikeCount: false, showCommentCount: false },
  },
];

const PREVIEW_SECTIONS = [
  {
    slug: 'preview-community',
    name: 'Masterclass Participants',
    tag: 'Bronze+',
    minRoleRank: 10,
    hasNew: true,
    position: 1,
    channels: [
      {
        slug: 'kurti-qa',
        name: 'Kurti Masterclass Q&A',
        minRoleRank: 10,
        minWriteRoleRank: 10,
        policySlug: 'intro-channel-policy',
        description: 'Ask pattern drafting questions and share optional photos/videos.',
        position: 1,
      },
      {
        slug: 'stitched-showcase',
        name: 'Show Your Stitched Kurtis',
        minRoleRank: 10,
        minWriteRoleRank: 10,
        policySlug: 'photo-story-policy',
        description: 'Share a photo and story of your finished garment.',
        position: 2,
      },
      {
        slug: 'announcements',
        name: 'Academy Announcements',
        minRoleRank: 10,
        minWriteRoleRank: 100,
        policySlug: 'announcements-readonly',
        description: 'Official mentor updates (mentor-only posting).',
        position: 3,
      },
    ],
  },
] as const;

/**
 * Legacy preview seed: baseline RBAC, 1-per-case courses, policies, and channels (no users).
 * Superseded by seedPreview.ts (users only) — kept for re-populating a demo-content preview DB.
 */
async function seedPreviewDB(): Promise<void> {
  const roleIdBySlug = new Map<string, number>();
  for (const r of PREVIEW_ROLES) {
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
  for (const p of PREVIEW_PERMISSIONS) {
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
  for (const slug of ['bronze', 'silver', 'gold', 'platinum', 'diamond']) {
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

  const adminRoleId = roleIdBySlug.get('admin');
  if (adminRoleId) {
    for (const permId of permIdByKey.values()) {
      await db
        .insert(rolePermissions)
        .values({ roleId: adminRoleId, permissionId: permId })
        .onConflictDoNothing();
    }
  }

  for (const apiPerm of PREVIEW_API_PERMISSIONS) {
    const permId = apiPerm.permissionKey ? (permIdByKey.get(apiPerm.permissionKey) ?? null) : null;
    const [existing] = await db
      .select({ id: apiPermissions.id })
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
    }
  }

  for (const c of PREVIEW_COURSES) {
    const [existingCourse] = await db
      .select({ id: courses.id })
      .from(courses)
      .where(and(eq(courses.slug, c.slug), isNull(courses.deletedAt)))
      .limit(1);

    if (!existingCourse) {
      const [courseRow] = await db
        .insert(courses)
        .values({
          slug: c.slug,
          title: c.title,
          description: `${c.title} — ${c.metadata.structure}.`,
          minRoleRank: c.minRoleRank,
          status: 'published',
          metadata: c.metadata,
        })
        .returning({ id: courses.id });

      if (!courseRow) continue;

      for (let idx = 0; idx < c.modules.length; idx++) {
        const modTitle = c.modules[idx]!;
        const [modRow] = await db
          .insert(modules)
          .values({
            courseId: courseRow.id,
            title: modTitle,
            description: `Module ${idx + 1}: ${modTitle}.`,
            position: idx + 1,
          })
          .returning({ id: modules.id });

        if (!modRow) continue;

        await db.insert(lessons).values({
          moduleId: modRow.id,
          title: `${modTitle} — Walkthrough`,
          description: `Drafting walkthrough for ${modTitle}.`,
          durationSeconds: 15 * 60 + idx * 5 * 60,
          isFreePreview: idx === 0,
          position: 1,
        });
      }
    }
  }

  const policyIdBySlug = new Map<string, number>();
  for (const pol of PREVIEW_POLICIES) {
    const [existingPolicy] = await db
      .select({ id: policies.id })
      .from(policies)
      .where(and(eq(policies.slug, pol.slug), isNull(policies.deletedAt)))
      .limit(1);

    if (existingPolicy) {
      policyIdBySlug.set(pol.slug, existingPolicy.id);
    } else {
      const [inserted] = await db
        .insert(policies)
        .values({
          slug: pol.slug,
          name: pol.name,
          description: pol.description,
          policyType: pol.policyType,
          config: pol.config,
        })
        .returning({ id: policies.id });
      if (inserted) policyIdBySlug.set(pol.slug, inserted.id);
    }
  }

  for (const sec of PREVIEW_SECTIONS) {
    let [sectionRow] = await db
      .select({ id: sections.id })
      .from(sections)
      .where(and(eq(sections.slug, sec.slug), isNull(sections.deletedAt)))
      .limit(1);

    if (!sectionRow) {
      const [inserted] = await db
        .insert(sections)
        .values({
          slug: sec.slug,
          name: sec.name,
          tag: sec.tag,
          minRoleRank: sec.minRoleRank,
          hasNew: sec.hasNew,
          position: sec.position,
        })
        .returning({ id: sections.id });
      sectionRow = inserted;
    }

    if (!sectionRow) continue;

    for (const ch of sec.channels) {
      const policyId = policyIdBySlug.get(ch.policySlug) ?? null;
      const [existingChannel] = await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.slug, ch.slug), isNull(channels.deletedAt)))
        .limit(1);

      if (!existingChannel) {
        await db.insert(channels).values({
          sectionId: sectionRow.id,
          policyId,
          slug: ch.slug,
          name: ch.name,
          description: ch.description,
          minRoleRank: ch.minRoleRank,
          minWriteRoleRank: ch.minWriteRoleRank,
          position: ch.position,
        });
      }
    }
  }

  console.log('Preview DB seed completed (RBAC, minimal courses, policies, and channels).');
}

seedPreviewDB()
  .catch((error) => {
    console.error('Preview seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
