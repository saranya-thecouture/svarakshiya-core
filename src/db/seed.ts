import { and, eq, isNull } from 'drizzle-orm';
import { db, pool } from './index.js';
import {
  apiPermissions,
  attachments,
  channels,
  courseAttachments,
  courses,
  lessons,
  modules,
  permissions,
  posts,
  rolePermissions,
  roles,
  sections,
  userProfiles,
  userRoles,
  users,
  type CourseMetadata,
} from './schema.js';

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
    method: 'GET',
    routePattern: '/api/v1/community/sections',
    isPublic: false,
    permissionKey: 'community:read',
  },
  {
    method: 'GET',
    routePattern: '/api/v1/community/posts',
    isPublic: false,
    permissionKey: 'community:read',
  },
] as const;

const SEED_COURSES: {
  slug: string;
  title: string;
  minRoleRank: number;
  metadata: CourseMetadata;
  modules: string[];
}[] = [
  {
    slug: 'kurti-pattern-masterclass',
    title: 'Kurti Pattern Making Masterclass (Live Zoom — 10 Dec 2026)',
    minRoleRank: 10, // Bronze+
    metadata: {
      badge: 'BRONZE+ • LIVE 10 DEC 2026',
      structure: '3 modules • 3-Hour Live Session',
      duration: '1 - 3 hours (Live Masterclass)',
      program: 'Live Masterclasses (Zoom)',
      cta: 'View Session Details',
      action: 'masterclass',
      art: 'kurti',
      mentor: 'Saranya Rambhilash',
      update: { tag: 'LIVE', text: 'Live Zoom Session • ₹99 Masterclass Offer' },
    },
    modules: [
      'Master Accurate Measurements',
      'Professional Kurti Pattern Drafting',
      'Custom-Fit Patterns',
    ],
  },
  {
    slug: 'masterclass-bonus-vault',
    title: 'Masterclass Special Bonus Vault (Worth ₹6,995)',
    minRoleRank: 10, // Bronze+
    metadata: {
      badge: 'BRONZE+ • 5 PRINTABLE GUIDES',
      structure: '5 printable reference guides',
      duration: '≤ 30 minutes (Quick Reference)',
      program: 'Masterclass Bonus Vault (₹6,995 Value)',
      cta: 'Preview 5 Bonuses',
      action: 'bonus',
      art: 'vault',
      mentor: 'Saranya Rambhilash',
    },
    modules: [
      'Complete Body Measurement Guide',
      'Neckline & Sleeve Drafting Reference',
      'Fabric Selection & Yardage Chart',
    ],
  },
  {
    slug: 'princess-cut-katori-blouse',
    title: 'Princess Cut & Katori Blouse Drafting',
    minRoleRank: 20, // Silver+
    metadata: {
      badge: 'SILVER+ • FOUNDATION',
      structure: '4 sections • 18 lectures',
      duration: '3 - 6 hours',
      program: 'Pattern Drafting Foundation Bundle [Demo]',
      cta: 'Start Learning',
      action: 'start',
      art: 'blouse',
      isNew: true,
      mentor: 'Saranya Rambhilash',
      update: { tag: 'NEW', text: '4 new armhole curve templates added' },
    },
    modules: [
      'Basic Bodice Sloper',
      'Princess Cut Dart Manipulation',
      'Double Katori Shaping',
      'Armhole & Neckline Finishing',
    ],
  },
  {
    slug: 'sleeve-armhole-mastery',
    title: 'Sleeve & Armhole Precision Drafting',
    minRoleRank: 30, // Gold+
    metadata: {
      badge: 'GOLD+ • INTERMEDIATE',
      structure: '3 sections • 12 lectures',
      duration: '1 - 3 hours (Live Masterclass)',
      program: 'Pattern Drafting Foundation Bundle [Demo]',
      cta: 'Start Learning',
      action: 'start',
      art: 'sleeve',
      mentor: 'Saranya Rambhilash',
    },
    modules: ['Cap Height & Bicep Ease', 'Puff, Raglan & Bell Sleeves', 'Eliminating Armhole Drag'],
  },
  {
    slug: 'boutique-bridal-lehenga-lab',
    title: 'Boutique Pro: Bridal Lehenga & Custom Grading',
    minRoleRank: 40, // Platinum+
    metadata: {
      badge: 'PLATINUM+ • BOUTIQUE PRO',
      structure: '6 sections • 24 lectures',
      duration: '6 - 10 hours',
      program: 'Boutique Pro Membership [Demo]',
      cta: 'Start Learning',
      action: 'start',
      art: 'boutique',
      mentor: 'Saranya Rambhilash',
    },
    modules: [
      'Kalidar Panel Math',
      'Can-Can & Waistband Engineering',
      'Multi-Size Boutique Grading',
    ],
  },
  {
    slug: 'diamond-atelier-mentorship',
    title: 'Diamond Atelier: Couture Draping & Production Line',
    minRoleRank: 50, // Diamond+
    metadata: {
      badge: 'DIAMOND • COUTURE ATELIER',
      structure: '5 sections • 20 lectures',
      duration: '6 - 10 hours',
      program: 'Boutique Pro Membership [Demo]',
      cta: 'Start Learning',
      action: 'start',
      art: 'collar',
      mentor: 'Saranya Rambhilash',
    },
    modules: [
      'French Curve & Corset Boning',
      'Couture Silk & Organza Handling',
      'Scaling Your Fashion Label',
    ],
  },
];

const SEED_SECTIONS = [
  {
    slug: 'masterclass-participants',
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
        description:
          'Dec 10 Zoom cohort channel — ask questions before and after the live session.',
        position: 1,
      },
      {
        slug: 'introduce',
        name: 'Introduce Yourself',
        minRoleRank: 10,
        description: 'Say hello — where you sew from and what you love to make.',
        position: 2,
      },
    ],
  },
  {
    slug: 'pattern-club',
    name: 'Pattern Club Members',
    tag: 'Silver+',
    minRoleRank: 20,
    hasNew: true,
    position: 2,
    channels: [
      {
        slug: 'fit-help',
        name: 'Drafting & Fit Help Desk',
        minRoleRank: 20,
        description: 'Stuck on a draft? Share photos and measurements for fit help.',
        position: 1,
      },
      {
        slug: 'stitched-kurtis',
        name: 'Show Your Stitched Kurtis',
        minRoleRank: 20,
        description: 'Show off finished kurtis made from your own patterns.',
        position: 2,
      },
    ],
  },
  {
    slug: 'boutique-pro',
    name: 'Boutique Pro Studio',
    tag: 'Gold+',
    minRoleRank: 30,
    hasNew: false,
    position: 3,
    channels: [
      {
        slug: 'blouse-studio',
        name: 'Blouse & Princess Cut Studio',
        minRoleRank: 30,
        description: 'Advanced bodice fitting, grading charts, and client consultations.',
        position: 1,
      },
      {
        slug: 'diamond-lounge',
        name: 'Diamond Couture Lounge',
        minRoleRank: 50,
        description: 'Private atelier critiques and production mentorship for Diamond members.',
        position: 2,
      },
    ],
  },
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

  // Ensure a seeded mentor user exists for sample community posts
  let [mentorUser] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.username, 'saranya_mentor'), isNull(users.deletedAt)))
    .limit(1);

  if (!mentorUser) {
    const [createdMentor] = await db
      .insert(users)
      .values({
        username: 'saranya_mentor',
        email: 'mentor@svarakshiya.com',
      })
      .returning({ id: users.id });
    mentorUser = createdMentor;

    if (mentorUser) {
      await db.insert(userProfiles).values({
        userId: mentorUser.id,
        firstName: 'Saranya',
        lastName: 'Rambhilash',
        headline: 'Founder & Lead Pattern Mentor',
      });
      const adminRoleId = roleIdBySlug.get('admin');
      if (adminRoleId) {
        await db
          .insert(userRoles)
          .values({ userId: mentorUser.id, roleId: adminRoleId })
          .onConflictDoNothing();
      }
    }
  }

  for (const c of SEED_COURSES) {
    const defaultCourseDesc = `${c.title} — ${c.metadata.structure}. Follow step-by-step pattern drafting lessons, download printable guides, and track your progress module by module.`;
    let [courseRow] = await db
      .select({ id: courses.id, description: courses.description })
      .from(courses)
      .where(and(eq(courses.slug, c.slug), isNull(courses.deletedAt)))
      .limit(1);

    if (!courseRow) {
      const [inserted] = await db
        .insert(courses)
        .values({
          slug: c.slug,
          title: c.title,
          description: defaultCourseDesc,
          minRoleRank: c.minRoleRank,
          status: 'published',
          metadata: c.metadata,
        })
        .returning({ id: courses.id, description: courses.description });
      courseRow = inserted;
    } else if (!courseRow.description) {
      await db
        .update(courses)
        .set({ description: defaultCourseDesc })
        .where(eq(courses.id, courseRow.id));
    }

    if (!courseRow) continue;

    for (const [idx, modTitle] of c.modules.entries()) {
      const defaultModDesc = `Module ${idx + 1} covering ${modTitle.toLowerCase()}.`;
      let [modRow] = await db
        .select({ id: modules.id, description: modules.description })
        .from(modules)
        .where(
          and(
            eq(modules.courseId, courseRow.id),
            eq(modules.title, modTitle),
            isNull(modules.deletedAt),
          ),
        )
        .limit(1);

      if (!modRow) {
        const [insertedMod] = await db
          .insert(modules)
          .values({
            courseId: courseRow.id,
            title: modTitle,
            description: defaultModDesc,
            position: idx + 1,
          })
          .returning({ id: modules.id, description: modules.description });
        modRow = insertedMod;
      } else if (!modRow.description) {
        await db
          .update(modules)
          .set({ description: defaultModDesc })
          .where(eq(modules.id, modRow.id));
      }

      if (!modRow) continue;

      const existingLessons = await db
        .select({ id: lessons.id })
        .from(lessons)
        .where(and(eq(lessons.moduleId, modRow.id), isNull(lessons.deletedAt)))
        .limit(1);

      if (existingLessons.length === 0) {
        const [lessonRow] = await db
          .insert(lessons)
          .values({
            moduleId: modRow.id,
            title: `${modTitle} — Walkthrough`,
            description: `Detailed drafting demonstration and fit notes for ${modTitle}. Keep your measuring tape, brown pattern paper, and French curve ready.`,
            durationSeconds: 18 * 60 + idx * 7 * 60 + 25,
            isFreePreview: idx === 0,
            position: 1,
          })
          .returning({ id: lessons.id });

        if (lessonRow && idx === 0) {
          const [attRow] = await db
            .insert(attachments)
            .values({
              bucket: 'svarakshiya-assets',
              objectKey: `courses/${c.slug}/module-1-guide.pdf`,
              fileName: `${c.slug}-drafting-guide.pdf`,
              mimeType: 'application/pdf',
              uploadedBy: mentorUser?.id ?? null,
            })
            .returning({ id: attachments.id });

          if (attRow) {
            await db.insert(courseAttachments).values({
              attachmentId: attRow.id,
              courseId: courseRow.id,
              moduleId: modRow.id,
              lessonId: lessonRow.id,
              title: `${modTitle} Reference Chart (PDF)`,
              position: 1,
            });
          }
        }
      }
    }
  }

  const channelIdBySlug = new Map<string, number>();
  for (const sec of SEED_SECTIONS) {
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
      let [chRow] = await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.slug, ch.slug), isNull(channels.deletedAt)))
        .limit(1);

      if (!chRow) {
        const [inserted] = await db
          .insert(channels)
          .values({
            sectionId: sectionRow.id,
            slug: ch.slug,
            name: ch.name,
            description: ch.description,
            minRoleRank: ch.minRoleRank,
            position: ch.position,
          })
          .returning({ id: channels.id });
        chRow = inserted;
      }

      if (chRow) channelIdBySlug.set(ch.slug, chRow.id);
    }
  }

  if (mentorUser) {
    const samplePosts = [
      {
        channelSlug: 'kurti-qa',
        postType: 'announcement',
        title: 'Welcome to the 10 Dec Kurti Masterclass Cohort!',
        body: 'Keep your measuring tape, brown pattern paper, and French curve ready. Drop any pre-session measurement questions right here.',
        topicTag: 'Masterclass',
        isPinned: true,
      },
      {
        channelSlug: 'introduce',
        postType: 'discussion',
        title: 'Share your sewing journey & city!',
        body: 'Tell us whether you stitch for yourself, family, or run a boutique — and which silhouette you want to master first.',
        topicTag: 'Introductions',
        isPinned: false,
      },
      {
        channelSlug: 'fit-help',
        postType: 'question',
        title: 'Armhole depth formula for 38" bust?',
        body: 'Remember to compare both chest/6 + 1.5" and direct armhole round checks before cutting your muslin.',
        topicTag: 'Drafting Formula',
        isPinned: false,
      },
      {
        channelSlug: 'blouse-studio',
        postType: 'showcase',
        title: 'Princess Cut Bridal Blouse Fitting Notes',
        body: 'Notice how shifting 0.5" into the princess seam apex removes front armhole gaping on silk brocade.',
        topicTag: 'Showcase',
        isPinned: false,
      },
    ];

    for (const p of samplePosts) {
      const channelId = channelIdBySlug.get(p.channelSlug);
      if (!channelId) continue;

      const [existingPost] = await db
        .select({ id: posts.id })
        .from(posts)
        .where(
          and(eq(posts.channelId, channelId), eq(posts.title, p.title), isNull(posts.deletedAt)),
        )
        .limit(1);

      if (!existingPost) {
        await db.insert(posts).values({
          channelId,
          authorId: mentorUser.id,
          postType: p.postType,
          title: p.title,
          body: p.body,
          topicTag: p.topicTag,
          isPinned: p.isPinned,
        });
      }
    }
  }

  console.log(
    'Seed completed: roles, permissions, courses, community sections, channels, and posts ready.',
  );
}

seed()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
