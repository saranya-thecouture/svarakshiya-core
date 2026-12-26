import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { and, asc, countDistinct, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { generateUsernameCandidate } from '../auth/auth.service.js';
import {
  attachments,
  channels,
  courses,
  lessonProgress,
  lessons,
  modules,
  permissions,
  policies,
  rolePermissions,
  roles,
  sections,
  userProfiles,
  userRoles,
  users,
  type ChannelPolicyConfig,
  type CourseMetadata,
} from '../../db/schema.js';
import {
  findCourseIdForLesson,
  findCourseIdForModule,
  recomputeCourseEnrollmentRollups,
} from '../courses/courses.progress.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import { s3Client } from '../../lib/s3.js';

/**
 * Rebuild the cached progress figures for a course after its content changed.
 *
 * Deliberately non-fatal: the content edit itself has already succeeded, and
 * enrollments.progress_percent is only a cache. Failing the admin request here
 * would leave the caller unsure whether their edit landed. A miss is repaired
 * by the next edit or by `bun run db:recompute:course-progress`.
 */
async function refreshCourseRollups(
  log: FastifyBaseLogger,
  courseId: number | null,
): Promise<void> {
  if (courseId === null) return;
  try {
    await recomputeCourseEnrollmentRollups(db, courseId);
  } catch (error) {
    log.error({ err: error, courseId }, 'Failed to recompute course progress rollups');
  }
}

function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `item-${Date.now()}`;
}

const courseMetadataSchema = z
  .object({
    structure: z.string().optional(),
    duration: z.string().optional(),
    program: z.string().optional(),
    cta: z.string().optional(),
    action: z.enum(['start', 'continue', 'review', 'unlock']).optional(),
    art: z
      .enum(['kurti', 'vault', 'blouse', 'sleeve', 'tape', 'boutique', 'collar', 'custom'])
      .optional(),
    customArtUrl: z.string().optional(),
    badge: z.string().optional(),
    isNew: z.boolean().optional(),
    price: z.string().optional(),
    mentor: z.string().optional(),
    accessDurationDays: z.number().int().min(0).max(3650).optional(),
  })
  .optional();

const channelPolicyConfigSchema = z.object({
  posting: z.object({
    allowLearnerPosts: z.boolean(),
    requireTitle: z.boolean(),
    requireDescription: z.boolean(),
    minDescriptionLength: z.number().int().min(0).optional(),
    mediaRule: z.enum([
      'none',
      'optional',
      'photo_only',
      'photo_required',
      'video_required',
      'media_required',
    ]),
    maxAttachments: z.number().int().min(0).max(20).optional(),
  }),
  reactions: z.object({
    allowLikes: z.boolean(),
    allowComments: z.boolean(),
    showLikeCount: z.boolean(),
    showCommentCount: z.boolean(),
  }),
});

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // 1. ROLES (for tier dropdowns)
  typed.get(
    '/roles',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List all active roles for tier rank selection',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await db
        .select({
          id: roles.slug,
          slug: roles.slug,
          name: roles.name,
          rank: roles.rank,
        })
        .from(roles)
        .where(isNull(roles.deletedAt))
        .orderBy(asc(roles.rank), asc(roles.id));
      return { roles: rows };
    },
  );

  // 2. COURSES MANAGEMENT
  typed.get(
    '/courses',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List all courses, modules, and lessons for admin management',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const courseRows = await db
        .select()
        .from(courses)
        .where(isNull(courses.deletedAt))
        .orderBy(asc(courses.id));

      const courseIds = courseRows.map((c) => c.id);
      const moduleRows =
        courseIds.length > 0
          ? await db
              .select()
              .from(modules)
              .where(and(inArray(modules.courseId, courseIds), isNull(modules.deletedAt)))
              .orderBy(asc(modules.position), asc(modules.id))
          : [];

      const moduleIds = moduleRows.map((m) => m.id);
      const lessonRows =
        moduleIds.length > 0
          ? await db
              .select()
              .from(lessons)
              .where(and(inArray(lessons.moduleId, moduleIds), isNull(lessons.deletedAt)))
              .orderBy(asc(lessons.position), asc(lessons.id))
          : [];

      const lessonIds = lessonRows.map((l) => l.id);
      const resourceRows =
        courseIds.length > 0 || lessonIds.length > 0
          ? await db
              .select()
              .from(attachments)
              .where(
                and(
                  isNull(attachments.deletedAt),
                  or(
                    ...(courseIds.length > 0
                      ? [
                          and(
                            eq(attachments.targetType, 'course'),
                            inArray(attachments.targetId, courseIds),
                          ),
                        ]
                      : []),
                    ...(lessonIds.length > 0
                      ? [
                          and(
                            eq(attachments.targetType, 'lesson'),
                            inArray(attachments.targetId, lessonIds),
                          ),
                        ]
                      : []),
                  ),
                ),
              )
              .orderBy(asc(attachments.position), asc(attachments.id))
          : [];

      const resourcesByCourse = new Map<
        number,
        { id: string; title: string; fileName: string; mimeType: string }[]
      >();
      const resourcesByLesson = new Map<
        number,
        { id: string; title: string; fileName: string; mimeType: string }[]
      >();
      for (const att of resourceRows) {
        if (!att.targetId) continue;
        const item = {
          id: att.publicId,
          title: att.title ?? att.fileName,
          fileName: att.fileName,
          mimeType: att.mimeType,
        };
        if (att.targetType === 'course') {
          const list = resourcesByCourse.get(att.targetId) ?? [];
          list.push(item);
          resourcesByCourse.set(att.targetId, list);
        } else if (att.targetType === 'lesson') {
          const list = resourcesByLesson.get(att.targetId) ?? [];
          list.push(item);
          resourcesByLesson.set(att.targetId, list);
        }
      }

      // How many learners have actually watched each lesson, so the admin UI can
      // say what a delete would cost before sending the request. One grouped
      // query for the whole page, not one per lesson.
      const learnerCountRows =
        lessonIds.length > 0
          ? await db
              .select({
                lessonId: lessonProgress.lessonId,
                learners: countDistinct(lessonProgress.userId),
              })
              .from(lessonProgress)
              .where(
                and(
                  inArray(lessonProgress.lessonId, lessonIds),
                  isNull(lessonProgress.deletedAt),
                  or(gt(lessonProgress.watchedSeconds, 0), eq(lessonProgress.isCompleted, true)),
                ),
              )
              .groupBy(lessonProgress.lessonId)
          : [];
      const learnersByLesson = new Map(learnerCountRows.map((r) => [r.lessonId, r.learners]));

      const lessonsByModule = new Map<number, typeof lessonRows>();
      for (const l of lessonRows) {
        const list = lessonsByModule.get(l.moduleId) ?? [];
        list.push(l);
        lessonsByModule.set(l.moduleId, list);
      }

      const modulesByCourse = new Map<
        number,
        {
          id: string;
          title: string;
          description: string | null;
          position: number;
          unlockAfterDays: number;
          lessons: {
            id: string;
            title: string;
            description: string | null;
            durationSeconds: number;
            practicePrompt: string | null;
            videoProviderId: string | null;
            isFreePreview: boolean;
            position: number;
            /** Learners with watch time on this lesson. Deleting it stops counting their progress. */
            learnerCount: number;
            resources: { id: string; title: string; fileName: string; mimeType: string }[];
          }[];
        }[]
      >();

      for (const m of moduleRows) {
        const list = modulesByCourse.get(m.courseId) ?? [];
        const modLessons = lessonsByModule.get(m.id) ?? [];
        list.push({
          id: m.publicId,
          title: m.title,
          description: m.description,
          position: m.position,
          unlockAfterDays: m.unlockAfterDays,
          lessons: modLessons.map((l) => ({
            id: l.publicId,
            title: l.title,
            description: l.description,
            durationSeconds: l.durationSeconds,
            practicePrompt: l.practicePrompt,
            videoProviderId: l.videoProviderId,
            isFreePreview: l.isFreePreview,
            position: l.position,
            learnerCount: learnersByLesson.get(l.id) ?? 0,
            resources: resourcesByLesson.get(l.id) ?? [],
          })),
        });
        modulesByCourse.set(m.courseId, list);
      }

      return {
        courses: await Promise.all(
          courseRows.map(async (c) => {
            let customArtPreviewUrl: string | undefined;
            if (c.metadata?.art === 'custom' && c.metadata.customArtUrl) {
              const raw = c.metadata.customArtUrl;
              if (raw.startsWith('http://') || raw.startsWith('https://')) {
                customArtPreviewUrl = raw;
              } else {
                const cmd = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: raw });
                customArtPreviewUrl = await getSignedUrl(
                  s3Client as unknown as Parameters<typeof getSignedUrl>[0],
                  cmd as unknown as Parameters<typeof getSignedUrl>[1],
                  { expiresIn: 3600 },
                );
              }
            }

            return {
              id: c.publicId,
              slug: c.slug,
              title: c.title,
              description: c.description,
              minRoleRank: c.minRoleRank,
              status: c.status,
              metadata: c.metadata ?? {},
              customArtPreviewUrl,
              resources: resourcesByCourse.get(c.id) ?? [],
              modules: modulesByCourse.get(c.id) ?? [],
            };
          }),
        ),
      };
    },
  );

  typed.post(
    '/courses/cover-presign',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Generate a presigned S3/MinIO PUT URL for uploading a custom course cover image',
        security: [{ bearerAuth: [] }],
        body: z.object({
          fileName: z.string().min(1).max(200),
          mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/, 'Only image files are supported'),
        }),
      },
    },
    async (request) => {
      const safeName = request.body.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectKey = `covers/courses/${Date.now()}-${safeName}`;
      const command = new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: objectKey,
        ContentType: request.body.mimeType,
      });
      const uploadUrl = await getSignedUrl(
        s3Client as unknown as Parameters<typeof getSignedUrl>[0],
        command as unknown as Parameters<typeof getSignedUrl>[1],
        { expiresIn: 900 },
      );

      return {
        uploadUrl,
        objectKey,
        bucket: env.S3_BUCKET,
      };
    },
  );

  typed.post(
    '/courses',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a new course',
        security: [{ bearerAuth: [] }],
        body: z.object({
          title: z.string().min(1).max(200),
          slug: z.string().min(1).max(160).optional(),
          description: z.string().nullable().optional(),
          minRoleRank: z.number().int().min(0).default(10),
          status: z.enum(['draft', 'published', 'archived']).default('published'),
          metadata: courseMetadataSchema,
        }),
      },
    },
    async (request) => {
      const slug = slugify(request.body.slug ?? request.body.title);
      const [existing] = await db
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.slug, slug), isNull(courses.deletedAt)))
        .limit(1);

      const finalSlug = existing ? `${slug}-${Date.now().toString(36)}` : slug;
      const [created] = await db
        .insert(courses)
        .values({
          title: request.body.title.trim(),
          slug: finalSlug,
          description: request.body.description ?? null,
          minRoleRank: request.body.minRoleRank,
          status: request.body.status,
          metadata: (request.body.metadata ?? { art: 'kurti' }) as CourseMetadata,
        })
        .returning();

      return {
        course: {
          id: created!.publicId,
          slug: created!.slug,
          title: created!.title,
          description: created!.description,
          minRoleRank: created!.minRoleRank,
          status: created!.status,
          metadata: created!.metadata ?? {},
          modules: [],
        },
      };
    },
  );

  typed.patch(
    '/courses/:courseId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update course details, tier, status, or metadata',
        security: [{ bearerAuth: [] }],
        params: z.object({ courseId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(1).max(200).optional(),
          slug: z.string().min(1).max(160).optional(),
          description: z.string().nullable().optional(),
          minRoleRank: z.number().int().min(0).optional(),
          status: z.enum(['draft', 'published', 'archived']).optional(),
          metadata: courseMetadataSchema,
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(courses)
        .where(and(eq(courses.publicId, request.params.courseId), isNull(courses.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      const nextMeta = request.body.metadata
        ? ({ ...(existing.metadata ?? {}), ...request.body.metadata } as CourseMetadata)
        : existing.metadata;

      const [updated] = await db
        .update(courses)
        .set({
          title: request.body.title?.trim() ?? existing.title,
          slug: request.body.slug ? slugify(request.body.slug) : existing.slug,
          description:
            request.body.description !== undefined
              ? request.body.description
              : existing.description,
          minRoleRank: request.body.minRoleRank ?? existing.minRoleRank,
          status: request.body.status ?? existing.status,
          metadata: nextMeta,
        })
        .where(eq(courses.id, existing.id))
        .returning();

      return {
        course: {
          id: updated!.publicId,
          slug: updated!.slug,
          title: updated!.title,
          description: updated!.description,
          minRoleRank: updated!.minRoleRank,
          status: updated!.status,
          metadata: updated!.metadata ?? {},
        },
      };
    },
  );

  typed.delete(
    '/courses/:courseId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a course',
        security: [{ bearerAuth: [] }],
        params: z.object({ courseId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.publicId, request.params.courseId), isNull(courses.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      await db.update(courses).set({ deletedAt: new Date() }).where(eq(courses.id, existing.id));

      return { ok: true };
    },
  );

  // MODULES CRUD
  typed.post(
    '/courses/:courseId/modules',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a module inside a course',
        security: [{ bearerAuth: [] }],
        params: z.object({ courseId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(1).max(200),
          description: z.string().nullable().optional(),
          position: z.number().int().min(0).optional(),
          unlockAfterDays: z.number().int().min(0).max(3650).optional(),
        }),
      },
    },
    async (request) => {
      const [courseRow] = await db
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.publicId, request.params.courseId), isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      const existingMods = await db
        .select({ position: modules.position })
        .from(modules)
        .where(and(eq(modules.courseId, courseRow.id), isNull(modules.deletedAt)));
      const nextPos =
        request.body.position ??
        (existingMods.length > 0 ? Math.max(...existingMods.map((m) => m.position)) + 1 : 0);

      const [created] = await db
        .insert(modules)
        .values({
          courseId: courseRow.id,
          title: request.body.title.trim(),
          description: request.body.description ?? null,
          position: nextPos,
          unlockAfterDays: request.body.unlockAfterDays ?? 0,
        })
        .returning();

      return {
        module: {
          id: created!.publicId,
          title: created!.title,
          description: created!.description,
          position: created!.position,
          unlockAfterDays: created!.unlockAfterDays,
          lessons: [],
        },
      };
    },
  );

  typed.patch(
    '/modules/:moduleId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a module',
        security: [{ bearerAuth: [] }],
        params: z.object({ moduleId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(1).max(200).optional(),
          description: z.string().nullable().optional(),
          position: z.number().int().min(0).optional(),
          unlockAfterDays: z.number().int().min(0).max(3650).optional(),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(modules)
        .where(and(eq(modules.publicId, request.params.moduleId), isNull(modules.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Module not found');
      }

      const [updated] = await db
        .update(modules)
        .set({
          title: request.body.title?.trim() ?? existing.title,
          description:
            request.body.description !== undefined
              ? request.body.description
              : existing.description,
          position: request.body.position ?? existing.position,
          unlockAfterDays: request.body.unlockAfterDays ?? existing.unlockAfterDays,
        })
        .where(eq(modules.id, existing.id))
        .returning();

      return {
        module: {
          id: updated!.publicId,
          title: updated!.title,
          description: updated!.description,
          position: updated!.position,
          unlockAfterDays: updated!.unlockAfterDays,
        },
      };
    },
  );

  typed.delete(
    '/modules/:moduleId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a module',
        security: [{ bearerAuth: [] }],
        params: z.object({ moduleId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: modules.id })
        .from(modules)
        .where(and(eq(modules.publicId, request.params.moduleId), isNull(modules.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Module not found');
      }

      const courseId = await findCourseIdForModule(db, existing.id);

      await db.update(modules).set({ deletedAt: new Date() }).where(eq(modules.id, existing.id));

      await refreshCourseRollups(request.log, courseId);

      return { ok: true };
    },
  );

  typed.patch(
    '/courses/:courseId/modules/reorder',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Reorder modules inside a course',
        security: [{ bearerAuth: [] }],
        params: z.object({ courseId: z.string().uuid() }),
        body: z.object({ moduleIds: z.array(z.string().uuid()).min(1) }),
      },
    },
    async (request) => {
      const [courseRow] = await db
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.publicId, request.params.courseId), isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      await Promise.all(
        request.body.moduleIds.map((modPublicId, index) =>
          db
            .update(modules)
            .set({ position: index })
            .where(
              and(
                eq(modules.publicId, modPublicId),
                eq(modules.courseId, courseRow.id),
                isNull(modules.deletedAt),
              ),
            ),
        ),
      );

      return { ok: true };
    },
  );

  // LESSONS CRUD
  typed.post(
    '/modules/:moduleId/lessons',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a lesson inside a module',
        security: [{ bearerAuth: [] }],
        params: z.object({ moduleId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(1).max(200),
          description: z.string().nullable().optional(),
          durationSeconds: z.number().int().min(0).default(0),
          practicePrompt: z.string().nullable().optional(),
          isFreePreview: z.boolean().default(false),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const [moduleRow] = await db
        .select({ id: modules.id })
        .from(modules)
        .where(and(eq(modules.publicId, request.params.moduleId), isNull(modules.deletedAt)))
        .limit(1);

      if (!moduleRow) {
        throw new AppError(404, 'NOT_FOUND', 'Module not found');
      }

      const existingLessons = await db
        .select({ position: lessons.position })
        .from(lessons)
        .where(and(eq(lessons.moduleId, moduleRow.id), isNull(lessons.deletedAt)));
      const nextPos =
        request.body.position ??
        (existingLessons.length > 0 ? Math.max(...existingLessons.map((l) => l.position)) + 1 : 0);

      const [created] = await db
        .insert(lessons)
        .values({
          moduleId: moduleRow.id,
          title: request.body.title.trim(),
          description: request.body.description ?? null,
          durationSeconds: request.body.durationSeconds,
          practicePrompt: request.body.practicePrompt ?? null,
          isFreePreview: request.body.isFreePreview,
          position: nextPos,
        })
        .returning();

      await refreshCourseRollups(request.log, await findCourseIdForModule(db, moduleRow.id));

      return {
        lesson: {
          id: created!.publicId,
          title: created!.title,
          description: created!.description,
          durationSeconds: created!.durationSeconds,
          practicePrompt: created!.practicePrompt,
          videoProviderId: created!.videoProviderId,
          isFreePreview: created!.isFreePreview,
          position: created!.position,
        },
      };
    },
  );

  typed.patch(
    '/lessons/:lessonId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a lesson',
        security: [{ bearerAuth: [] }],
        params: z.object({ lessonId: z.string().uuid() }),
        body: z.object({
          moduleId: z.string().uuid().optional(),
          title: z.string().min(1).max(200).optional(),
          description: z.string().nullable().optional(),
          durationSeconds: z.number().int().min(0).optional(),
          practicePrompt: z.string().nullable().optional(),
          isFreePreview: z.boolean().optional(),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(lessons)
        .where(and(eq(lessons.publicId, request.params.lessonId), isNull(lessons.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found');
      }

      let nextModuleId = existing.moduleId;
      let nextPosition = request.body.position ?? existing.position;
      if (request.body.moduleId) {
        const [targetMod] = await db
          .select({ id: modules.id })
          .from(modules)
          .where(and(eq(modules.publicId, request.body.moduleId), isNull(modules.deletedAt)))
          .limit(1);
        if (!targetMod) {
          throw new AppError(404, 'NOT_FOUND', 'Target module not found');
        }
        if (targetMod.id !== existing.moduleId) {
          nextModuleId = targetMod.id;
          const targetLessons = await db
            .select({ position: lessons.position })
            .from(lessons)
            .where(and(eq(lessons.moduleId, targetMod.id), isNull(lessons.deletedAt)));
          nextPosition =
            request.body.position ??
            (targetLessons.length > 0 ? Math.max(...targetLessons.map((l) => l.position)) + 1 : 0);
        }
      }

      const [updated] = await db
        .update(lessons)
        .set({
          moduleId: nextModuleId,
          title: request.body.title?.trim() ?? existing.title,
          description:
            request.body.description !== undefined
              ? request.body.description
              : existing.description,
          durationSeconds: request.body.durationSeconds ?? existing.durationSeconds,
          practicePrompt:
            request.body.practicePrompt !== undefined
              ? request.body.practicePrompt
              : existing.practicePrompt,
          isFreePreview: request.body.isFreePreview ?? existing.isFreePreview,
          position: nextPosition,
        })
        .where(eq(lessons.id, existing.id))
        .returning();

      const previousCourseId = await findCourseIdForModule(db, existing.moduleId);
      const currentCourseId = await findCourseIdForModule(db, nextModuleId);
      await refreshCourseRollups(request.log, currentCourseId);
      if (previousCourseId !== null && previousCourseId !== currentCourseId) {
        await refreshCourseRollups(request.log, previousCourseId);
      }

      return {
        lesson: {
          id: updated!.publicId,
          title: updated!.title,
          description: updated!.description,
          durationSeconds: updated!.durationSeconds,
          practicePrompt: updated!.practicePrompt,
          videoProviderId: updated!.videoProviderId,
          isFreePreview: updated!.isFreePreview,
          position: updated!.position,
        },
      };
    },
  );

  typed.delete(
    '/lessons/:lessonId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a lesson',
        description:
          'Refuses with 409 LESSON_HAS_PROGRESS when learners have already watched it, so the ' +
          'caller can confirm. Pass force=true to delete anyway.',
        security: [{ bearerAuth: [] }],
        params: z.object({ lessonId: z.string().uuid() }),
        querystring: z.object({
          force: z.coerce.boolean().optional().default(false),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: lessons.id })
        .from(lessons)
        .where(and(eq(lessons.publicId, request.params.lessonId), isNull(lessons.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found');
      }

      if (!request.query.force) {
        const [progressRow] = await db
          .select({ learners: countDistinct(lessonProgress.userId) })
          .from(lessonProgress)
          .where(
            and(
              eq(lessonProgress.lessonId, existing.id),
              isNull(lessonProgress.deletedAt),
              or(gt(lessonProgress.watchedSeconds, 0), eq(lessonProgress.isCompleted, true)),
            ),
          );
        const learnerCount = progressRow?.learners ?? 0;
        if (learnerCount > 0) {
          throw new AppError(
            409,
            'LESSON_HAS_PROGRESS',
            `${learnerCount} learner${learnerCount === 1 ? '' : 's'} already watched this lesson. ` +
              'Deleting it drops it from their progress; their watch history is kept but no ' +
              'longer counted. Confirm to delete anyway.',
            { learnerCount },
          );
        }
      }

      const courseId = await findCourseIdForLesson(db, existing.id);

      await db.update(lessons).set({ deletedAt: new Date() }).where(eq(lessons.id, existing.id));

      await refreshCourseRollups(request.log, courseId);

      return { ok: true };
    },
  );

  typed.patch(
    '/modules/:moduleId/lessons/reorder',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Reorder lessons inside a module',
        security: [{ bearerAuth: [] }],
        params: z.object({ moduleId: z.string().uuid() }),
        body: z.object({ lessonIds: z.array(z.string().uuid()).min(1) }),
      },
    },
    async (request) => {
      const [moduleRow] = await db
        .select({ id: modules.id })
        .from(modules)
        .where(and(eq(modules.publicId, request.params.moduleId), isNull(modules.deletedAt)))
        .limit(1);

      if (!moduleRow) {
        throw new AppError(404, 'NOT_FOUND', 'Module not found');
      }

      await Promise.all(
        request.body.lessonIds.map((lessonPublicId, index) =>
          db
            .update(lessons)
            .set({ position: index })
            .where(
              and(
                eq(lessons.publicId, lessonPublicId),
                eq(lessons.moduleId, moduleRow.id),
                isNull(lessons.deletedAt),
              ),
            ),
        ),
      );

      return { ok: true };
    },
  );

  // 3. COMMUNITY MANAGEMENT (Sections, Channels, Policies)
  typed.get(
    '/community',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List all sections, channels, and policies for admin management',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const [sectionRows, channelRows, policyRows] = await Promise.all([
        db
          .select()
          .from(sections)
          .where(isNull(sections.deletedAt))
          .orderBy(asc(sections.position), asc(sections.id)),
        db
          .select()
          .from(channels)
          .where(isNull(channels.deletedAt))
          .orderBy(asc(channels.position), asc(channels.id)),
        db
          .select()
          .from(policies)
          .where(and(eq(policies.policyType, 'channel'), isNull(policies.deletedAt)))
          .orderBy(asc(policies.id)),
      ]);

      const policyById = new Map(policyRows.map((p) => [p.id, p]));
      const channelsBySection = new Map<number, typeof channelRows>();
      for (const ch of channelRows) {
        const list = channelsBySection.get(ch.sectionId) ?? [];
        list.push(ch);
        channelsBySection.set(ch.sectionId, list);
      }

      return {
        sections: sectionRows.map((s) => ({
          id: s.publicId,
          slug: s.slug,
          name: s.name,
          tag: s.tag,
          hasNew: s.hasNew,
          visibility: s.visibility,
          minRoleRank: s.minRoleRank,
          position: s.position,
          channels: (channelsBySection.get(s.id) ?? []).map((ch) => {
            const pol = ch.policyId ? policyById.get(ch.policyId) : undefined;
            return {
              id: ch.publicId,
              sectionId: s.publicId,
              slug: ch.slug,
              name: ch.name,
              description: ch.description,
              minRoleRank: ch.minRoleRank,
              minWriteRoleRank: ch.minWriteRoleRank,
              position: ch.position,
              policyId: pol?.publicId ?? null,
              policyName: pol?.name ?? null,
            };
          }),
        })),
        policies: policyRows.map((p) => ({
          id: p.publicId,
          slug: p.slug,
          name: p.name,
          description: p.description,
          policyType: p.policyType,
          config: p.config,
        })),
      };
    },
  );

  // SECTIONS CRUD
  typed.post(
    '/community/sections',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a community section',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(160),
          slug: z.string().min(1).max(160).optional(),
          tag: z.string().max(40).nullable().optional(),
          hasNew: z.boolean().default(false),
          visibility: z.enum(['rank', 'permission', 'public']).default('rank'),
          minRoleRank: z.number().int().min(0).default(10),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const baseSlug = slugify(request.body.slug ?? request.body.name);
      const [dup] = await db
        .select({ id: sections.id })
        .from(sections)
        .where(and(eq(sections.slug, baseSlug), isNull(sections.deletedAt)))
        .limit(1);

      const existingSections = await db
        .select({ position: sections.position })
        .from(sections)
        .where(isNull(sections.deletedAt));
      const nextPos =
        request.body.position ??
        (existingSections.length > 0
          ? Math.max(...existingSections.map((s) => s.position)) + 1
          : 0);

      const [created] = await db
        .insert(sections)
        .values({
          name: request.body.name.trim(),
          slug: dup ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug,
          tag: request.body.tag ?? null,
          hasNew: request.body.hasNew,
          visibility: request.body.visibility,
          minRoleRank: request.body.minRoleRank,
          position: nextPos,
        })
        .returning();

      return {
        section: {
          id: created!.publicId,
          slug: created!.slug,
          name: created!.name,
          tag: created!.tag,
          hasNew: created!.hasNew,
          visibility: created!.visibility,
          minRoleRank: created!.minRoleRank,
          position: created!.position,
          channels: [],
        },
      };
    },
  );

  typed.patch(
    '/community/sections/:sectionId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a community section',
        security: [{ bearerAuth: [] }],
        params: z.object({ sectionId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(1).max(160).optional(),
          tag: z.string().max(40).nullable().optional(),
          hasNew: z.boolean().optional(),
          visibility: z.enum(['rank', 'permission', 'public']).optional(),
          minRoleRank: z.number().int().min(0).optional(),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(sections)
        .where(and(eq(sections.publicId, request.params.sectionId), isNull(sections.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Section not found');
      }

      const [updated] = await db
        .update(sections)
        .set({
          name: request.body.name?.trim() ?? existing.name,
          tag: request.body.tag !== undefined ? request.body.tag : existing.tag,
          hasNew: request.body.hasNew ?? existing.hasNew,
          visibility: request.body.visibility ?? existing.visibility,
          minRoleRank: request.body.minRoleRank ?? existing.minRoleRank,
          position: request.body.position ?? existing.position,
        })
        .where(eq(sections.id, existing.id))
        .returning();

      return {
        section: {
          id: updated!.publicId,
          slug: updated!.slug,
          name: updated!.name,
          tag: updated!.tag,
          hasNew: updated!.hasNew,
          visibility: updated!.visibility,
          minRoleRank: updated!.minRoleRank,
          position: updated!.position,
        },
      };
    },
  );

  typed.delete(
    '/community/sections/:sectionId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a community section',
        security: [{ bearerAuth: [] }],
        params: z.object({ sectionId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: sections.id })
        .from(sections)
        .where(and(eq(sections.publicId, request.params.sectionId), isNull(sections.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Section not found');
      }

      await db.update(sections).set({ deletedAt: new Date() }).where(eq(sections.id, existing.id));

      return { ok: true };
    },
  );

  typed.patch(
    '/community/sections/reorder',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Reorder community sections',
        security: [{ bearerAuth: [] }],
        body: z.object({ sectionIds: z.array(z.string().uuid()).min(1) }),
      },
    },
    async (request) => {
      await Promise.all(
        request.body.sectionIds.map((secPublicId, index) =>
          db
            .update(sections)
            .set({ position: index })
            .where(and(eq(sections.publicId, secPublicId), isNull(sections.deletedAt))),
        ),
      );

      return { ok: true };
    },
  );

  typed.patch(
    '/community/sections/:sectionId/channels/reorder',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Reorder channels inside a community section',
        security: [{ bearerAuth: [] }],
        params: z.object({ sectionId: z.string().uuid() }),
        body: z.object({ channelIds: z.array(z.string().uuid()).min(1) }),
      },
    },
    async (request) => {
      const [sectionRow] = await db
        .select({ id: sections.id })
        .from(sections)
        .where(and(eq(sections.publicId, request.params.sectionId), isNull(sections.deletedAt)))
        .limit(1);

      if (!sectionRow) {
        throw new AppError(404, 'NOT_FOUND', 'Section not found');
      }

      await Promise.all(
        request.body.channelIds.map((chPublicId, index) =>
          db
            .update(channels)
            .set({ position: index })
            .where(
              and(
                eq(channels.publicId, chPublicId),
                eq(channels.sectionId, sectionRow.id),
                isNull(channels.deletedAt),
              ),
            ),
        ),
      );

      return { ok: true };
    },
  );

  // CHANNELS CRUD
  typed.post(
    '/community/channels',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a channel inside a section and optionally assign a policy',
        security: [{ bearerAuth: [] }],
        body: z.object({
          sectionId: z.string().uuid(),
          name: z.string().min(1).max(160),
          slug: z.string().min(1).max(160).optional(),
          description: z.string().max(500).default(''),
          policyId: z.string().uuid().nullable().optional(),
          minRoleRank: z.number().int().min(0).default(10),
          minWriteRoleRank: z.number().int().min(0).default(10),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const [sectionRow] = await db
        .select({ id: sections.id, publicId: sections.publicId })
        .from(sections)
        .where(and(eq(sections.publicId, request.body.sectionId), isNull(sections.deletedAt)))
        .limit(1);

      if (!sectionRow) {
        throw new AppError(404, 'NOT_FOUND', 'Section not found');
      }

      let resolvedPolicyId: number | null = null;
      let policyName: string | null = null;
      if (request.body.policyId) {
        const [pol] = await db
          .select({ id: policies.id, name: policies.name })
          .from(policies)
          .where(and(eq(policies.publicId, request.body.policyId), isNull(policies.deletedAt)))
          .limit(1);
        if (!pol) {
          throw new AppError(404, 'NOT_FOUND', 'Policy not found');
        }
        resolvedPolicyId = pol.id;
        policyName = pol.name;
      }

      const baseSlug = slugify(request.body.slug ?? request.body.name);
      const [dup] = await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.slug, baseSlug), isNull(channels.deletedAt)))
        .limit(1);

      const existingChannels = await db
        .select({ position: channels.position })
        .from(channels)
        .where(and(eq(channels.sectionId, sectionRow.id), isNull(channels.deletedAt)));
      const nextPos =
        request.body.position ??
        (existingChannels.length > 0
          ? Math.max(...existingChannels.map((c) => c.position)) + 1
          : 0);

      const [created] = await db
        .insert(channels)
        .values({
          sectionId: sectionRow.id,
          policyId: resolvedPolicyId,
          name: request.body.name.trim(),
          slug: dup ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug,
          description: request.body.description,
          minRoleRank: request.body.minRoleRank,
          minWriteRoleRank: request.body.minWriteRoleRank,
          position: nextPos,
        })
        .returning();

      return {
        channel: {
          id: created!.publicId,
          sectionId: sectionRow.publicId,
          slug: created!.slug,
          name: created!.name,
          description: created!.description,
          minRoleRank: created!.minRoleRank,
          minWriteRoleRank: created!.minWriteRoleRank,
          position: created!.position,
          policyId: request.body.policyId ?? null,
          policyName,
        },
      };
    },
  );

  typed.patch(
    '/community/channels/:channelId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a channel (section, policy, tiers, name, description)',
        security: [{ bearerAuth: [] }],
        params: z.object({ channelId: z.string().uuid() }),
        body: z.object({
          sectionId: z.string().uuid().optional(),
          name: z.string().min(1).max(160).optional(),
          description: z.string().max(500).optional(),
          policyId: z.string().uuid().nullable().optional(),
          minRoleRank: z.number().int().min(0).optional(),
          minWriteRoleRank: z.number().int().min(0).optional(),
          position: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(channels)
        .where(and(eq(channels.publicId, request.params.channelId), isNull(channels.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Channel not found');
      }

      let nextSectionId = existing.sectionId;
      if (request.body.sectionId) {
        const [sec] = await db
          .select({ id: sections.id })
          .from(sections)
          .where(and(eq(sections.publicId, request.body.sectionId), isNull(sections.deletedAt)))
          .limit(1);
        if (!sec) throw new AppError(404, 'NOT_FOUND', 'Target section not found');
        nextSectionId = sec.id;
      }

      let nextPolicyId = existing.policyId;
      if (request.body.policyId !== undefined) {
        if (request.body.policyId === null) {
          nextPolicyId = null;
        } else {
          const [pol] = await db
            .select({ id: policies.id })
            .from(policies)
            .where(and(eq(policies.publicId, request.body.policyId), isNull(policies.deletedAt)))
            .limit(1);
          if (!pol) throw new AppError(404, 'NOT_FOUND', 'Policy not found');
          nextPolicyId = pol.id;
        }
      }

      const [updated] = await db
        .update(channels)
        .set({
          sectionId: nextSectionId,
          policyId: nextPolicyId,
          name: request.body.name?.trim() ?? existing.name,
          description: request.body.description ?? existing.description,
          minRoleRank: request.body.minRoleRank ?? existing.minRoleRank,
          minWriteRoleRank: request.body.minWriteRoleRank ?? existing.minWriteRoleRank,
          position: request.body.position ?? existing.position,
        })
        .where(eq(channels.id, existing.id))
        .returning();

      return {
        channel: {
          id: updated!.publicId,
          name: updated!.name,
          description: updated!.description,
          minRoleRank: updated!.minRoleRank,
          minWriteRoleRank: updated!.minWriteRoleRank,
          position: updated!.position,
        },
      };
    },
  );

  typed.delete(
    '/community/channels/:channelId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a community channel',
        security: [{ bearerAuth: [] }],
        params: z.object({ channelId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.publicId, request.params.channelId), isNull(channels.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Channel not found');
      }

      await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, existing.id));

      return { ok: true };
    },
  );

  // POLICIES CRUD
  typed.post(
    '/community/policies',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a channel policy',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(160),
          slug: z.string().min(1).max(160).optional(),
          description: z.string().max(500).default(''),
          config: channelPolicyConfigSchema,
        }),
      },
    },
    async (request) => {
      const baseSlug = slugify(request.body.slug ?? request.body.name);
      const [dup] = await db
        .select({ id: policies.id })
        .from(policies)
        .where(and(eq(policies.slug, baseSlug), isNull(policies.deletedAt)))
        .limit(1);

      const [created] = await db
        .insert(policies)
        .values({
          name: request.body.name.trim(),
          slug: dup ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug,
          description: request.body.description,
          policyType: 'channel',
          config: request.body.config as ChannelPolicyConfig,
        })
        .returning();

      return {
        policy: {
          id: created!.publicId,
          slug: created!.slug,
          name: created!.name,
          description: created!.description,
          policyType: created!.policyType,
          config: created!.config,
        },
      };
    },
  );

  typed.patch(
    '/community/policies/:policyId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a channel policy',
        security: [{ bearerAuth: [] }],
        params: z.object({ policyId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(1).max(160).optional(),
          description: z.string().max(500).optional(),
          config: channelPolicyConfigSchema.optional(),
        }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select()
        .from(policies)
        .where(and(eq(policies.publicId, request.params.policyId), isNull(policies.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Policy not found');
      }

      const [updated] = await db
        .update(policies)
        .set({
          name: request.body.name?.trim() ?? existing.name,
          description: request.body.description ?? existing.description,
          config: (request.body.config ?? existing.config) as ChannelPolicyConfig,
        })
        .where(eq(policies.id, existing.id))
        .returning();

      return {
        policy: {
          id: updated!.publicId,
          slug: updated!.slug,
          name: updated!.name,
          description: updated!.description,
          policyType: updated!.policyType,
          config: updated!.config,
        },
      };
    },
  );

  typed.delete(
    '/community/policies/:policyId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Soft-delete a channel policy',
        security: [{ bearerAuth: [] }],
        params: z.object({ policyId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: policies.id })
        .from(policies)
        .where(and(eq(policies.publicId, request.params.policyId), isNull(policies.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Policy not found');
      }

      await db.update(policies).set({ deletedAt: new Date() }).where(eq(policies.id, existing.id));

      return { ok: true };
    },
  );

  // 4. COURSE & LESSON RESOURCES (PDFs, Guides, Attachments)
  typed.post(
    '/resources/presign',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Generate a presigned S3/MinIO PUT URL for uploading a course or lesson resource',
        security: [{ bearerAuth: [] }],
        body: z.object({
          targetType: z.enum(['course', 'lesson']),
          targetId: z.string().uuid(),
          fileName: z.string().min(1).max(200),
          mimeType: z
            .string()
            .regex(/^(image|video)\/[a-zA-Z0-9.+-]+$|^application\/pdf$/, 'Unsupported MIME type'),
        }),
      },
    },
    async (request) => {
      const safeName = request.body.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectKey = `resources/${request.body.targetType}/${request.body.targetId}/${Date.now()}-${safeName}`;
      const command = new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: objectKey,
        ContentType: request.body.mimeType,
      });
      const uploadUrl = await getSignedUrl(
        s3Client as unknown as Parameters<typeof getSignedUrl>[0],
        command as unknown as Parameters<typeof getSignedUrl>[1],
        { expiresIn: 900 },
      );

      return {
        uploadUrl,
        objectKey,
        bucket: env.S3_BUCKET,
      };
    },
  );

  typed.post(
    '/resources',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Attach an uploaded resource file to a course or lesson',
        security: [{ bearerAuth: [] }],
        body: z.object({
          targetType: z.enum(['course', 'lesson']),
          targetId: z.string().uuid(),
          title: z.string().min(1).max(200),
          bucket: z.string().min(1).max(120),
          objectKey: z.string().min(1).max(500),
          fileName: z.string().min(1).max(200),
          mimeType: z.string().min(1).max(120),
          sizeBytes: z.number().int().min(0).optional(),
        }),
      },
    },
    async (request) => {
      let internalTargetId: number | null = null;
      if (request.body.targetType === 'course') {
        const [c] = await db
          .select({ id: courses.id })
          .from(courses)
          .where(and(eq(courses.publicId, request.body.targetId), isNull(courses.deletedAt)))
          .limit(1);
        internalTargetId = c?.id ?? null;
      } else {
        const [l] = await db
          .select({ id: lessons.id })
          .from(lessons)
          .where(and(eq(lessons.publicId, request.body.targetId), isNull(lessons.deletedAt)))
          .limit(1);
        internalTargetId = l?.id ?? null;
      }

      if (!internalTargetId) {
        throw new AppError(404, 'NOT_FOUND', 'Target course or lesson not found');
      }

      const [created] = await db
        .insert(attachments)
        .values({
          targetType: request.body.targetType,
          targetId: internalTargetId,
          title: request.body.title.trim(),
          bucket: request.body.bucket,
          objectKey: request.body.objectKey,
          fileName: request.body.fileName,
          mimeType: request.body.mimeType,
          sizeBytes: request.body.sizeBytes ?? null,
          uploadedBy: request.authUser?.userId ?? null,
        })
        .returning();

      return {
        resource: {
          id: created!.publicId,
          title: created!.title ?? created!.fileName,
          fileName: created!.fileName,
          mimeType: created!.mimeType,
        },
      };
    },
  );

  typed.delete(
    '/resources/:resourceId',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Remove a resource attachment from a course or lesson',
        security: [{ bearerAuth: [] }],
        params: z.object({ resourceId: z.string().uuid() }),
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(
          and(eq(attachments.publicId, request.params.resourceId), isNull(attachments.deletedAt)),
        )
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Resource not found');
      }

      await db
        .update(attachments)
        .set({ deletedAt: new Date() })
        .where(eq(attachments.id, existing.id));

      return { ok: true };
    },
  );

  // 7. USER, ROLE & PERMISSION MANAGER
  typed.get(
    '/users',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List all users with their profile info and assigned roles',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const now = new Date();
      const [userRows, roleRows] = await Promise.all([
        db
          .select({
            id: users.id,
            publicId: users.publicId,
            username: users.username,
            email: users.email,
            isActive: users.isActive,
            lastLoginAt: users.lastLoginAt,
            createdAt: users.createdAt,
            firstName: userProfiles.firstName,
            lastName: userProfiles.lastName,
            headline: userProfiles.headline,
          })
          .from(users)
          .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
          .where(isNull(users.deletedAt))
          .orderBy(desc(users.createdAt), asc(users.id)),
        db
          .select({
            userId: userRoles.userId,
            slug: roles.slug,
            name: roles.name,
            rank: roles.rank,
          })
          .from(userRoles)
          .innerJoin(roles, and(eq(userRoles.roleId, roles.id), isNull(roles.deletedAt)))
          .where(
            and(
              isNull(userRoles.deletedAt),
              or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
            ),
          )
          .orderBy(asc(roles.rank), asc(roles.id)),
      ]);

      const rolesByUser = new Map<number, { slug: string; name: string; rank: number }[]>();
      for (const r of roleRows) {
        const list = rolesByUser.get(r.userId) ?? [];
        list.push({ slug: r.slug, name: r.name, rank: r.rank });
        rolesByUser.set(r.userId, list);
      }

      return {
        users: userRows.map((u) => {
          const assigned = rolesByUser.get(u.id) ?? [];
          const maxRank = assigned.reduce((max, r) => Math.max(max, r.rank), 0);
          return {
            id: u.publicId,
            username: u.username,
            email: u.email,
            firstName: u.firstName ?? u.username,
            lastName: u.lastName ?? '',
            headline: u.headline ?? '',
            isActive: u.isActive,
            lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
            createdAt: u.createdAt.toISOString(),
            roles: assigned,
            maxRank,
          };
        }),
      };
    },
  );

  typed.post(
    '/users',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Pre-onboard a user by email with assigned roles',
        security: [{ bearerAuth: [] }],
        body: z.object({
          email: z
            .string()
            .trim()
            .email()
            .transform((v) => v.toLowerCase()),
          firstName: z.string().trim().max(100).optional(),
          lastName: z.string().trim().max(100).optional(),
          roleSlugs: z.array(z.string().trim().min(1)).min(1, 'Select at least one role'),
        }),
      },
    },
    async (request, reply) => {
      const { email, firstName, lastName, roleSlugs } = request.body;

      const [existing] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, email), isNull(users.deletedAt)))
        .limit(1);

      if (existing) {
        throw new AppError(409, 'USER_EXISTS', 'A user with this email already exists');
      }

      const uniqueSlugs = Array.from(new Set(roleSlugs));
      const matchedRoles = await db
        .select({ id: roles.id, slug: roles.slug, name: roles.name, rank: roles.rank })
        .from(roles)
        .where(and(inArray(roles.slug, uniqueSlugs), isNull(roles.deletedAt)));

      if (matchedRoles.length !== uniqueSlugs.length) {
        throw new AppError(400, 'INVALID_ROLE', 'One or more selected roles do not exist');
      }

      const createdUser = await db.transaction(async (tx) => {
        const [newUser] = await tx
          .insert(users)
          .values({
            username: generateUsernameCandidate(email),
            email,
            passwordHash: null,
            isActive: true,
          })
          .returning({
            id: users.id,
            publicId: users.publicId,
            username: users.username,
            email: users.email,
            isActive: users.isActive,
            createdAt: users.createdAt,
          });

        if (!newUser) {
          throw new AppError(500, 'USER_CREATE_FAILED', 'Failed to create user');
        }

        await tx.insert(userProfiles).values({
          userId: newUser.id,
          firstName: firstName || '',
          lastName: lastName || null,
        });

        await tx.insert(userRoles).values(
          matchedRoles.map((r) => ({
            userId: newUser.id,
            roleId: r.id,
          })),
        );

        return newUser;
      });

      const sortedRoles = [...matchedRoles]
        .sort((a, b) => a.rank - b.rank)
        .map(({ slug, name, rank }) => ({ slug, name, rank }));

      return reply.code(201).send({
        user: {
          id: createdUser.publicId,
          username: createdUser.username,
          email: createdUser.email,
          firstName: firstName || createdUser.username,
          lastName: lastName || '',
          headline: '',
          isActive: createdUser.isActive,
          lastLoginAt: null,
          createdAt: createdUser.createdAt.toISOString(),
          roles: sortedRoles,
          maxRank: sortedRoles.reduce((max, r) => Math.max(max, r.rank), 0),
        },
      });
    },
  );

  typed.patch(
    '/users/:userId/roles',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Replace assigned roles for a user',
        security: [{ bearerAuth: [] }],
        params: z.object({ userId: z.string().uuid() }),
        body: z.object({
          roleSlugs: z.array(z.string().trim().min(1)).min(1, 'Select at least one role'),
        }),
      },
    },
    async (request) => {
      const [targetUser] = await db
        .select({ id: users.id, publicId: users.publicId })
        .from(users)
        .where(and(eq(users.publicId, request.params.userId), isNull(users.deletedAt)))
        .limit(1);

      if (!targetUser) {
        throw new AppError(404, 'NOT_FOUND', 'User not found');
      }

      const uniqueSlugs = Array.from(new Set(request.body.roleSlugs));
      const matchedRoles = await db
        .select({ id: roles.id, slug: roles.slug, name: roles.name, rank: roles.rank })
        .from(roles)
        .where(and(inArray(roles.slug, uniqueSlugs), isNull(roles.deletedAt)));

      if (matchedRoles.length !== uniqueSlugs.length) {
        throw new AppError(400, 'INVALID_ROLE', 'One or more selected roles do not exist');
      }

      if (
        request.authUser?.userId === targetUser.id &&
        !matchedRoles.some((r) => r.slug === 'admin')
      ) {
        throw new AppError(400, 'VALIDATION_ERROR', 'You cannot remove your own admin role');
      }

      await db.transaction(async (tx) => {
        await tx.delete(userRoles).where(eq(userRoles.userId, targetUser.id));
        await tx.insert(userRoles).values(
          matchedRoles.map((r) => ({
            userId: targetUser.id,
            roleId: r.id,
          })),
        );
      });

      const sortedRoles = [...matchedRoles]
        .sort((a, b) => a.rank - b.rank)
        .map(({ slug, name, rank }) => ({ slug, name, rank }));

      return {
        userId: targetUser.publicId,
        roles: sortedRoles,
        maxRank: sortedRoles.reduce((max, r) => Math.max(max, r.rank), 0),
      };
    },
  );

  typed.patch(
    '/users/:userId/status',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Activate or suspend a user account',
        security: [{ bearerAuth: [] }],
        params: z.object({ userId: z.string().uuid() }),
        body: z.object({ isActive: z.boolean() }),
      },
    },
    async (request) => {
      const [targetUser] = await db
        .select({ id: users.id, publicId: users.publicId })
        .from(users)
        .where(and(eq(users.publicId, request.params.userId), isNull(users.deletedAt)))
        .limit(1);

      if (!targetUser) {
        throw new AppError(404, 'NOT_FOUND', 'User not found');
      }

      if (request.authUser?.userId === targetUser.id && !request.body.isActive) {
        throw new AppError(400, 'VALIDATION_ERROR', 'You cannot suspend your own account');
      }

      await db
        .update(users)
        .set({ isActive: request.body.isActive })
        .where(eq(users.id, targetUser.id));

      return { userId: targetUser.publicId, isActive: request.body.isActive };
    },
  );

  typed.get(
    '/rbac',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List all roles, permissions, and role-permission assignments',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const now = new Date();
      const [roleRows, permRows, rpRows, urRows] = await Promise.all([
        db
          .select({
            id: roles.id,
            slug: roles.slug,
            name: roles.name,
            rank: roles.rank,
            isSystem: roles.isSystem,
          })
          .from(roles)
          .where(isNull(roles.deletedAt))
          .orderBy(asc(roles.rank), asc(roles.id)),
        db
          .select({
            id: permissions.id,
            key: permissions.key,
            module: permissions.module,
            description: permissions.description,
          })
          .from(permissions)
          .where(isNull(permissions.deletedAt))
          .orderBy(asc(permissions.module), asc(permissions.key)),
        db
          .select({
            roleId: rolePermissions.roleId,
            permissionKey: permissions.key,
          })
          .from(rolePermissions)
          .innerJoin(
            permissions,
            and(eq(rolePermissions.permissionId, permissions.id), isNull(permissions.deletedAt)),
          )
          .where(isNull(rolePermissions.deletedAt)),
        db
          .select({
            roleId: userRoles.roleId,
            userId: userRoles.userId,
          })
          .from(userRoles)
          .innerJoin(users, and(eq(userRoles.userId, users.id), isNull(users.deletedAt)))
          .where(
            and(
              isNull(userRoles.deletedAt),
              or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
            ),
          ),
      ]);

      const permsByRole = new Map<number, string[]>();
      for (const row of rpRows) {
        const list = permsByRole.get(row.roleId) ?? [];
        list.push(row.permissionKey);
        permsByRole.set(row.roleId, list);
      }

      const userCountByRole = new Map<number, number>();
      for (const row of urRows) {
        userCountByRole.set(row.roleId, (userCountByRole.get(row.roleId) ?? 0) + 1);
      }

      return {
        roles: roleRows.map((r) => ({
          slug: r.slug,
          name: r.name,
          rank: r.rank,
          isSystem: r.isSystem,
          permissionKeys: (permsByRole.get(r.id) ?? []).sort(),
          userCount: userCountByRole.get(r.id) ?? 0,
        })),
        permissions: permRows.map((p) => ({
          key: p.key,
          module: p.module,
          description: p.description ?? '',
        })),
      };
    },
  );

  typed.put(
    '/roles/:slug/permissions',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update permissions assigned to a role',
        security: [{ bearerAuth: [] }],
        params: z.object({ slug: z.string().trim().min(1) }),
        body: z.object({
          permissionKeys: z.array(z.string().trim().min(1)),
        }),
      },
    },
    async (request) => {
      const [roleRow] = await db
        .select({ id: roles.id, slug: roles.slug })
        .from(roles)
        .where(and(eq(roles.slug, request.params.slug), isNull(roles.deletedAt)))
        .limit(1);

      if (!roleRow) {
        throw new AppError(404, 'NOT_FOUND', 'Role not found');
      }

      const uniqueKeys = Array.from(new Set(request.body.permissionKeys));
      if (roleRow.slug === 'admin' && !uniqueKeys.includes('admin:access')) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Cannot remove admin:access from the admin role',
        );
      }

      const matchedPerms =
        uniqueKeys.length === 0
          ? []
          : await db
              .select({ id: permissions.id, key: permissions.key })
              .from(permissions)
              .where(and(inArray(permissions.key, uniqueKeys), isNull(permissions.deletedAt)));

      if (matchedPerms.length !== uniqueKeys.length) {
        throw new AppError(400, 'INVALID_PERMISSION', 'One or more permissions do not exist');
      }

      await db.transaction(async (tx) => {
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, roleRow.id));
        if (matchedPerms.length > 0) {
          await tx.insert(rolePermissions).values(
            matchedPerms.map((p) => ({
              roleId: roleRow.id,
              permissionId: p.id,
            })),
          );
        }
      });

      return {
        slug: roleRow.slug,
        permissionKeys: matchedPerms.map((p) => p.key).sort(),
      };
    },
  );
}
