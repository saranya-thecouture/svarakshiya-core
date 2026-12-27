import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { and, asc, desc, eq, gt, gte, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { s3Client } from '../../lib/s3.js';
import {
  attachments,
  courses,
  enrollments,
  lessonProgress,
  lessons,
  modules,
  roles,
  userProfiles,
  userRoles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import {
  computeAggregateCoveragePercent,
  computeLessonCoveragePercent,
} from './courses.progress.js';
import {
  canOpenContent,
  canViewCourseShell,
  requireAuth,
  requirePermission,
} from '../../lib/rbac.js';
import {
  getLessonPlayback,
  getLocalHlsManifest,
  getVideoStreamProvider,
  initLessonVideoUpload,
  transcodeLocalVideoToHls,
  verifyLocalHlsSignature,
} from '../../lib/video-stream.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getCourseUnlockAnchorDate(userId: number, courseMinRoleRank: number): Promise<Date> {
  const now = new Date();
  const [roleRow] = await db
    .select({ grantedAt: userRoles.createdAt })
    .from(userRoles)
    .innerJoin(roles, and(eq(userRoles.roleId, roles.id), isNull(roles.deletedAt)))
    .where(
      and(
        eq(userRoles.userId, userId),
        isNull(userRoles.deletedAt),
        or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
        gte(roles.rank, courseMinRoleRank),
      ),
    )
    .orderBy(asc(userRoles.createdAt))
    .limit(1);

  if (roleRow) {
    return roleRow.grantedAt;
  }

  const [userRow] = await db
    .select({ createdAt: users.createdAt })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);

  return userRow?.createdAt ?? now;
}

function getModuleUnlockState(
  anchorDate: Date,
  unlockAfterDays: number,
  canBypass: boolean,
): { isLocked: boolean; unlocksAt: string | null } {
  if (unlockAfterDays <= 0) {
    return { isLocked: false, unlocksAt: null };
  }
  const unlocksAtDate = new Date(anchorDate.getTime() + unlockAfterDays * 86_400_000);
  return {
    isLocked: !canBypass && Date.now() < unlocksAtDate.getTime(),
    unlocksAt: unlocksAtDate.toISOString(),
  };
}

function getCourseExpiryState(
  anchorDate: Date,
  accessDurationDays: number | undefined,
  canBypass: boolean,
): { accessDurationDays: number | null; expiresAt: string | null; isExpired: boolean } {
  if (!accessDurationDays || accessDurationDays <= 0) {
    return { accessDurationDays: null, expiresAt: null, isExpired: false };
  }
  const expiresAtDate = new Date(anchorDate.getTime() + accessDurationDays * 86_400_000);
  return {
    accessDurationDays,
    expiresAt: expiresAtDate.toISOString(),
    isExpired: !canBypass && Date.now() >= expiresAtDate.getTime(),
  };
}

async function assertModuleUnlockedForUser(
  moduleId: number,
  courseMinRoleRank: number,
  userId: number,
  canBypass: boolean,
  accessDurationDays?: number,
): Promise<void> {
  if (canBypass) return;
  const anchorDate = await getCourseUnlockAnchorDate(userId, courseMinRoleRank);
  const expiry = getCourseExpiryState(anchorDate, accessDurationDays, false);
  if (expiry.isExpired) {
    throw new AppError(403, 'COURSE_EXPIRED', 'Your access to this course has expired');
  }
  const [modRow] = await db
    .select({ unlockAfterDays: modules.unlockAfterDays })
    .from(modules)
    .where(and(eq(modules.id, moduleId), isNull(modules.deletedAt)))
    .limit(1);
  if (!modRow || modRow.unlockAfterDays <= 0) return;
  const state = getModuleUnlockState(anchorDate, modRow.unlockAfterDays, false);
  if (state.isLocked && state.unlocksAt) {
    const label = new Date(state.unlocksAt).toLocaleDateString('en-IN', {
      dateStyle: 'medium',
      timeZone: 'Asia/Kolkata',
    });
    throw new AppError(403, 'MODULE_LOCKED', `This module unlocks on ${label}`);
  }
}

async function resolveCustomArtUrl(raw: string | undefined): Promise<string | undefined> {
  if (!raw) return undefined;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  const cmd = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: raw });
  return getSignedUrl(
    s3Client as unknown as Parameters<typeof getSignedUrl>[0],
    cmd as unknown as Parameters<typeof getSignedUrl>[1],
    { expiresIn: 3600 },
  );
}
const AUTO_COMPLETE_COVERAGE_PERCENT = 100;

async function isPreviousLessonIncomplete(
  courseInternalId: number,
  targetLessonInternalId: number,
  userId: number,
): Promise<boolean> {
  const modRows = await db
    .select({ id: modules.id })
    .from(modules)
    .where(and(eq(modules.courseId, courseInternalId), isNull(modules.deletedAt)))
    .orderBy(asc(modules.position), asc(modules.id));

  const modIds = modRows.map((m) => m.id);
  if (modIds.length === 0) return false;

  const modOrder = new Map(modIds.map((id, idx) => [id, idx]));
  const rawLessons = await db
    .select({
      id: lessons.id,
      moduleId: lessons.moduleId,
      position: lessons.position,
    })
    .from(lessons)
    .where(and(inArray(lessons.moduleId, modIds), isNull(lessons.deletedAt)))
    .orderBy(asc(lessons.position), asc(lessons.id));

  rawLessons.sort((a, b) => (modOrder.get(a.moduleId) ?? 0) - (modOrder.get(b.moduleId) ?? 0));

  const idx = rawLessons.findIndex((l) => l.id === targetLessonInternalId);
  if (idx <= 0) return false;

  const prevLesson = rawLessons[idx - 1];
  if (!prevLesson) return false;

  const [prevProg] = await db
    .select({ isCompleted: lessonProgress.isCompleted })
    .from(lessonProgress)
    .where(
      and(
        eq(lessonProgress.userId, userId),
        eq(lessonProgress.lessonId, prevLesson.id),
        isNull(lessonProgress.deletedAt),
      ),
    )
    .limit(1);

  return !prevProg?.isCompleted;
}

function mergeWatchedRanges(
  existing: [number, number][],
  incoming: [number, number][],
  maxDuration: number,
): [number, number][] {
  const combined: [number, number][] = [];
  for (const [rawStart, rawEnd] of [...existing, ...incoming]) {
    const start = Math.max(0, Math.floor(rawStart));
    const end = maxDuration > 0 ? Math.min(maxDuration, Math.ceil(rawEnd)) : Math.ceil(rawEnd);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      combined.push([start, end]);
    }
  }
  if (combined.length === 0) return [];
  combined.sort((a, b) => a[0] - b[0]);

  const merged: [number, number][] = [combined[0]!];
  for (let i = 1; i < combined.length; i += 1) {
    const [curStart, curEnd] = combined[i]!;
    const last = merged[merged.length - 1]!;
    if (curStart <= last[1] + 1) {
      last[1] = Math.max(last[1], curEnd);
    } else {
      merged.push([curStart, curEnd]);
    }
  }
  return merged;
}

function sumWatchedSeconds(ranges: [number, number][]): number {
  let total = 0;
  for (const [start, end] of ranges) {
    if (end > start) total += end - start;
  }
  return Math.round(total);
}

const courseItemSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  minRoleRank: z.number().int(),
  status: z.enum(['available', 'in-progress', 'completed', 'expired', 'locked']),
  progress: z.number().int().optional(),
  structure: z.string(),
  modules: z.array(z.string()),
  duration: z.string(),
  program: z.string(),
  cta: z.string(),
  action: z.enum(['masterclass', 'bonus', 'continue', 'start', 'unlock']),
  art: z.enum(['kurti', 'vault', 'blouse', 'sleeve', 'tape', 'boutique', 'collar', 'custom']),
  customArtUrl: z.string().optional(),
  badge: z.string().optional(),
  isNew: z.boolean().optional(),
  price: z.string().optional(),
  mentor: z.string().optional(),
  accessDurationDays: z.number().int().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  update: z.object({ tag: z.string().optional(), text: z.string() }).optional(),
});

const resourceSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
});

const lessonDetailSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string().nullable(),
  durationSeconds: z.number().int(),
  practicePrompt: z.string().nullable(),
  videoProviderId: z.string().nullable(),
  isFreePreview: z.boolean(),
  position: z.number().int(),
  watchedSeconds: z.number().int(),
  lastPositionSeconds: z.number().int(),
  progressPercent: z.number().int(),
  isCompleted: z.boolean(),
  isLocked: z.boolean(),
  resources: z.array(resourceSchema),
});

const moduleDetailSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string().nullable(),
  position: z.number().int(),
  unlockAfterDays: z.number().int(),
  isLocked: z.boolean(),
  unlocksAt: z.string().nullable(),
  progressPercent: z.number().int(),
  lessons: z.array(lessonDetailSchema),
});

const courseDetailSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  minRoleRank: z.number().int(),
  progressPercent: z.number().int(),
  totalLessons: z.number().int(),
  completedLessons: z.number().int(),
  totalDurationSeconds: z.number().int(),
  art: z.enum(['kurti', 'vault', 'blouse', 'sleeve', 'tape', 'boutique', 'collar', 'custom']),
  customArtUrl: z.string().optional(),
  mentor: z.string().optional(),
  badge: z.string().optional(),
  accessDurationDays: z.number().int().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  modules: z.array(moduleDetailSchema),
  resources: z.array(resourceSchema),
});

export async function coursesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (request, reply) => {
    if (request.routeOptions.url === '/api/v1/courses/local-hls/:lessonId/:file') {
      return;
    }
    return requireAuth(request, reply);
  });
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/',
    {
      schema: {
        tags: ['Courses'],
        summary: 'List published courses accessible to the current user rank',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            courses: z.array(courseItemSchema),
            maxRank: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId, maxRank } = request.authUser;
      const allCourseRows = await db
        .select()
        .from(courses)
        .where(and(eq(courses.status, 'published'), isNull(courses.deletedAt)))
        .orderBy(asc(courses.minRoleRank), asc(courses.id));

      // Show all unlocked courses (<= maxRank) plus only the immediate next rank as locked.
      // TODO: Scope visibility and rank checks by course track/set (e.g. Tailoring vs Folk Art)
      // when multi-track programs are introduced so Bronze in one track does not unlock another.
      const nextLockedRank =
        allCourseRows.find((c) => c.minRoleRank > maxRank)?.minRoleRank ?? null;
      const courseRows = allCourseRows.filter(
        (c) =>
          c.minRoleRank <= maxRank || (nextLockedRank !== null && c.minRoleRank === nextLockedRank),
      );

      if (courseRows.length === 0) {
        return { courses: [], maxRank };
      }

      const courseIds = courseRows.map((c) => c.id);
      const [moduleRows, enrollmentRows] = await Promise.all([
        db
          .select()
          .from(modules)
          .where(and(inArray(modules.courseId, courseIds), isNull(modules.deletedAt)))
          .orderBy(asc(modules.position), asc(modules.id)),
        db
          .select()
          .from(enrollments)
          .where(
            and(
              eq(enrollments.userId, userId),
              inArray(enrollments.courseId, courseIds),
              isNull(enrollments.deletedAt),
            ),
          ),
      ]);

      const modulesByCourse = new Map<number, string[]>();
      for (const m of moduleRows) {
        const list = modulesByCourse.get(m.courseId) ?? [];
        list.push(m.title);
        modulesByCourse.set(m.courseId, list);
      }

      const enrollmentByCourse = new Map<number, (typeof enrollmentRows)[number]>();
      for (const e of enrollmentRows) {
        enrollmentByCourse.set(e.courseId, e);
      }

      const canBypass = request.authUser.permissions.includes('admin:access');
      const items = await Promise.all(
        courseRows.map(async (c) => {
          const meta = c.metadata;
          const isLocked = c.minRoleRank > maxRank;
          const enr = enrollmentByCourse.get(c.id);
          const anchorDate = !isLocked
            ? await getCourseUnlockAnchorDate(userId, c.minRoleRank)
            : null;
          const expiry = anchorDate
            ? getCourseExpiryState(anchorDate, meta?.accessDurationDays, canBypass)
            : { accessDurationDays: null, expiresAt: null, isExpired: false };

          let uiStatus: 'available' | 'in-progress' | 'completed' | 'expired' | 'locked' =
            'available';
          if (isLocked) uiStatus = 'locked';
          else if (expiry.isExpired || enr?.status === 'expired') uiStatus = 'expired';
          else if (enr?.status === 'completed') uiStatus = 'completed';
          else if (enr && enr.progressPercent > 0) uiStatus = 'in-progress';

          const art = meta?.art ?? 'kurti';
          const customArtUrl =
            art === 'custom' ? await resolveCustomArtUrl(meta?.customArtUrl) : undefined;

          return {
            id: c.publicId,
            slug: c.slug,
            title: c.title,
            minRoleRank: c.minRoleRank,
            status: uiStatus,
            progress: isLocked ? undefined : enr?.progressPercent,
            structure: meta?.structure ?? '',
            modules: modulesByCourse.get(c.id) ?? [],
            duration: meta?.duration ?? '1 - 3 hours (Live Masterclass)',
            program: meta?.program ?? 'Pattern Drafting Foundation Bundle [Demo]',
            cta: isLocked
              ? 'Unlock Course'
              : uiStatus === 'expired'
                ? 'Access Expired'
                : uiStatus === 'in-progress'
                  ? 'Continue'
                  : (meta?.cta ?? 'Start Learning'),
            action: isLocked
              ? ('unlock' as const)
              : uiStatus === 'in-progress'
                ? ('continue' as const)
                : (meta?.action ?? 'start'),
            art,
            customArtUrl,
            badge: meta?.badge,
            isNew: meta?.isNew,
            price: meta?.price,
            mentor: meta?.mentor,
            accessDurationDays: expiry.accessDurationDays,
            expiresAt: expiry.expiresAt,
            update: meta?.update,
          };
        }),
      );

      return { courses: items, maxRank };
    },
  );

  typed.get(
    '/:courseId',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Get course overview, modules, lessons, resources, and per-lesson progress',
        security: [{ bearerAuth: [] }],
        params: z.object({
          courseId: z.string().min(1),
        }),
        response: {
          200: courseDetailSchema,
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId } = request.authUser;
      const { courseId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select()
        .from(courses)
        .where(and(whereKey, eq(courses.status, 'published'), isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      if (!canViewCourseShell(request.authUser, courseRow.minRoleRank)) {
        throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this course');
      }

      const moduleRows = await db
        .select()
        .from(modules)
        .where(and(eq(modules.courseId, courseRow.id), isNull(modules.deletedAt)))
        .orderBy(asc(modules.position), asc(modules.id));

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
      const [progressRows, attachmentRows] = await Promise.all([
        lessonIds.length > 0
          ? db
              .select()
              .from(lessonProgress)
              .where(
                and(
                  eq(lessonProgress.userId, userId),
                  inArray(lessonProgress.lessonId, lessonIds),
                  isNull(lessonProgress.deletedAt),
                ),
              )
          : Promise.resolve([]),
        db
          .select()
          .from(attachments)
          .where(
            and(
              isNull(attachments.deletedAt),
              or(
                and(eq(attachments.targetType, 'course'), eq(attachments.targetId, courseRow.id)),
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
          .orderBy(asc(attachments.position), asc(attachments.id)),
      ]);

      const progressByLesson = new Map(progressRows.map((p) => [p.lessonId, p]));
      const resourcesByLesson = new Map<number, z.infer<typeof resourceSchema>[]>();
      const courseResources: z.infer<typeof resourceSchema>[] = [];

      for (const attachment of attachmentRows) {
        const resItem = {
          id: attachment.publicId,
          title: attachment.title ?? attachment.fileName,
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
        };
        if (attachment.targetType === 'lesson' && attachment.targetId) {
          const list = resourcesByLesson.get(attachment.targetId) ?? [];
          list.push(resItem);
          resourcesByLesson.set(attachment.targetId, list);
        } else {
          courseResources.push(resItem);
        }
      }

      const moduleOrder = new Map(moduleRows.map((m, idx) => [m.id, idx]));
      lessonRows.sort(
        (a, b) => (moduleOrder.get(a.moduleId) ?? 0) - (moduleOrder.get(b.moduleId) ?? 0),
      );

      const canBypassLock = request.authUser.permissions.includes('admin:access');
      const anchorDate = await getCourseUnlockAnchorDate(userId, courseRow.minRoleRank);
      const courseExpiry = getCourseExpiryState(
        anchorDate,
        courseRow.metadata?.accessDurationDays,
        canBypassLock,
      );
      if (courseExpiry.isExpired) {
        throw new AppError(403, 'COURSE_EXPIRED', 'Your access to this course has expired');
      }
      const moduleUnlockById = new Map<number, { isLocked: boolean; unlocksAt: string | null }>();
      for (const m of moduleRows) {
        moduleUnlockById.set(
          m.id,
          getModuleUnlockState(anchorDate, m.unlockAfterDays, canBypassLock),
        );
      }

      const lessonsByModule = new Map<number, z.infer<typeof lessonDetailSchema>[]>();
      const coverageItems: {
        durationSeconds: number;
        watchedSeconds: number;
        isCompleted: boolean;
      }[] = [];
      let totalLessons = 0;
      let completedLessons = 0;
      let totalDurationSeconds = 0;
      let prevLessonCompleted = true;

      for (const l of lessonRows) {
        const prog = progressByLesson.get(l.id);
        const isCompleted = prog?.isCompleted ?? false;
        const modLocked = moduleUnlockById.get(l.moduleId)?.isLocked ?? false;
        const isLocked = !canBypassLock && (modLocked || !prevLessonCompleted);
        prevLessonCompleted = isCompleted;
        const watchedSeconds = prog?.watchedSeconds ?? 0;
        const lastPositionSeconds = prog?.lastPositionSeconds ?? 0;
        const lessonProgressPercent = computeLessonCoveragePercent(
          watchedSeconds,
          l.durationSeconds,
          isCompleted,
        );
        totalLessons += 1;
        if (isCompleted) completedLessons += 1;
        totalDurationSeconds += l.durationSeconds;
        coverageItems.push({
          durationSeconds: l.durationSeconds,
          watchedSeconds,
          isCompleted,
        });

        const list = lessonsByModule.get(l.moduleId) ?? [];
        list.push({
          id: l.publicId,
          title: l.title,
          description: l.description,
          durationSeconds: l.durationSeconds,
          practicePrompt: l.practicePrompt,
          videoProviderId: l.videoProviderId,
          isFreePreview: l.isFreePreview,
          position: l.position,
          watchedSeconds,
          lastPositionSeconds,
          progressPercent: lessonProgressPercent,
          isCompleted,
          isLocked,
          resources: resourcesByLesson.get(l.id) ?? [],
        });
        lessonsByModule.set(l.moduleId, list);
      }

      const progressPercent = computeAggregateCoveragePercent(coverageItems);

      return {
        id: courseRow.publicId,
        slug: courseRow.slug,
        title: courseRow.title,
        description: courseRow.description,
        minRoleRank: courseRow.minRoleRank,
        progressPercent,
        totalLessons,
        completedLessons,
        totalDurationSeconds,
        art: courseRow.metadata?.art ?? 'kurti',
        customArtUrl:
          courseRow.metadata?.art === 'custom'
            ? await resolveCustomArtUrl(courseRow.metadata.customArtUrl)
            : undefined,
        mentor: courseRow.metadata?.mentor,
        badge: courseRow.metadata?.badge,
        accessDurationDays: courseExpiry.accessDurationDays,
        expiresAt: courseExpiry.expiresAt,
        modules: moduleRows.map((m) => {
          const modLessons = lessonsByModule.get(m.id) ?? [];
          const unlockState = moduleUnlockById.get(m.id) ?? { isLocked: false, unlocksAt: null };
          return {
            id: m.publicId,
            title: m.title,
            description: m.description,
            position: m.position,
            unlockAfterDays: m.unlockAfterDays,
            isLocked: unlockState.isLocked,
            unlocksAt: unlockState.unlocksAt,
            progressPercent: computeAggregateCoveragePercent(modLessons),
            lessons: modLessons,
          };
        }),
        resources: courseResources,
      };
    },
  );

  typed.post(
    '/:courseId/lessons/:lessonId/progress',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Update watched seconds or completion status for a lesson',
        security: [{ bearerAuth: [] }],
        params: z.object({
          courseId: z.string().min(1),
          lessonId: z.string().uuid(),
        }),
        body: z.object({
          watchedRanges: z.array(z.tuple([z.number().min(0), z.number().min(0)])).optional(),
          lastPositionSeconds: z.number().int().min(0).optional(),
          durationSeconds: z.number().int().min(0).optional(),
          watchedSeconds: z.number().int().min(0).optional(),
          isCompleted: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            lessonId: z.string().uuid(),
            watchedSeconds: z.number().int(),
            lastPositionSeconds: z.number().int(),
            lessonProgressPercent: z.number().int(),
            isCompleted: z.boolean(),
            progressPercent: z.number().int(),
            /** False for staff, whose viewing is not recorded. */
            recorded: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId, isStaff } = request.authUser;
      const { courseId, lessonId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select()
        .from(courses)
        .where(and(whereKey, eq(courses.status, 'published'), isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      if (!canOpenContent(request.authUser, courseRow.minRoleRank)) {
        throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this course');
      }

      const [lessonRow] = await db
        .select({ lesson: lessons })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(lessons.publicId, lessonId),
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        )
        .limit(1);

      if (!lessonRow) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found in this course');
      }

      const canBypass = request.authUser.permissions.includes('admin:access');
      await assertModuleUnlockedForUser(
        lessonRow.lesson.moduleId,
        courseRow.minRoleRank,
        userId,
        canBypass,
        courseRow.metadata?.accessDurationDays,
      );
      if (
        !canBypass &&
        (await isPreviousLessonIncomplete(courseRow.id, lessonRow.lesson.id, userId))
      ) {
        throw new AppError(
          403,
          'LESSON_LOCKED',
          'Complete the previous lesson to 100% to unlock this lesson',
        );
      }

      const [existing] = await db
        .select()
        .from(lessonProgress)
        .where(
          and(
            eq(lessonProgress.userId, userId),
            eq(lessonProgress.lessonId, lessonRow.lesson.id),
            isNull(lessonProgress.deletedAt),
          ),
        )
        .limit(1);

      const effectiveDuration =
        request.body.durationSeconds && request.body.durationSeconds > 0
          ? request.body.durationSeconds
          : lessonRow.lesson.durationSeconds;

      if (
        request.body.durationSeconds &&
        request.body.durationSeconds > 0 &&
        request.body.durationSeconds !== lessonRow.lesson.durationSeconds
      ) {
        await db
          .update(lessons)
          .set({ durationSeconds: request.body.durationSeconds })
          .where(eq(lessons.id, lessonRow.lesson.id));
      }

      const existingRanges = existing?.watchedRanges ?? [];
      const nextRanges =
        request.body.watchedRanges && request.body.watchedRanges.length > 0
          ? mergeWatchedRanges(existingRanges, request.body.watchedRanges, effectiveDuration)
          : existingRanges;

      const nextWatched =
        request.body.watchedRanges && request.body.watchedRanges.length > 0
          ? sumWatchedSeconds(nextRanges)
          : (request.body.watchedSeconds ?? existing?.watchedSeconds ?? 0);

      const rawLastPos = request.body.lastPositionSeconds ?? existing?.lastPositionSeconds ?? 0;
      const nextLastPos =
        effectiveDuration > 0 ? Math.min(effectiveDuration, Math.max(0, rawLastPos)) : rawLastPos;

      const lessonCoveragePercent = computeLessonCoveragePercent(
        nextWatched,
        effectiveDuration,
        existing?.isCompleted ?? false,
      );
      const nextCompleted =
        request.body.isCompleted !== undefined
          ? request.body.isCompleted
          : Boolean(
              existing?.isCompleted || lessonCoveragePercent >= AUTO_COMPLETE_COVERAGE_PERCENT,
            );
      const completedAt = nextCompleted ? (existing?.completedAt ?? new Date()) : null;

      if (isStaff) {
        // Nothing is written for staff, so the figures below are what their
        // view would have been, not a record of it.
        return {
          lessonId,
          watchedSeconds: nextWatched,
          lastPositionSeconds: nextLastPos,
          lessonProgressPercent: computeLessonCoveragePercent(
            nextWatched,
            effectiveDuration,
            nextCompleted,
          ),
          isCompleted: nextCompleted,
          progressPercent: 0,
          recorded: false,
        };
      }

      if (existing) {
        await db
          .update(lessonProgress)
          .set({
            watchedSeconds: nextWatched,
            watchedRanges: nextRanges,
            lastPositionSeconds: nextLastPos,
            isCompleted: nextCompleted,
            completedAt,
          })
          .where(eq(lessonProgress.id, existing.id));
      } else {
        await db.insert(lessonProgress).values({
          userId,
          lessonId: lessonRow.lesson.id,
          watchedSeconds: nextWatched,
          watchedRanges: nextRanges,
          lastPositionSeconds: nextLastPos,
          isCompleted: nextCompleted,
          completedAt,
        });
      }

      const allCourseLessons = await db
        .select({ id: lessons.id, durationSeconds: lessons.durationSeconds })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        );

      const allIds = allCourseLessons.map((l) => l.id);
      const progressRows =
        allIds.length > 0
          ? await db
              .select({
                lessonId: lessonProgress.lessonId,
                watchedSeconds: lessonProgress.watchedSeconds,
                isCompleted: lessonProgress.isCompleted,
              })
              .from(lessonProgress)
              .where(
                and(
                  eq(lessonProgress.userId, userId),
                  inArray(lessonProgress.lessonId, allIds),
                  isNull(lessonProgress.deletedAt),
                ),
              )
          : [];

      const progMap = new Map(progressRows.map((p) => [p.lessonId, p]));
      const courseCoverageItems = allCourseLessons.map((l) => {
        const p = progMap.get(l.id);
        return {
          durationSeconds: l.durationSeconds,
          watchedSeconds: p?.watchedSeconds ?? 0,
          isCompleted: p?.isCompleted ?? false,
        };
      });
      const progressPercent = computeAggregateCoveragePercent(courseCoverageItems);
      const allCompleted =
        courseCoverageItems.length > 0 && courseCoverageItems.every((item) => item.isCompleted);

      const [existingEnrollment] = await db
        .select()
        .from(enrollments)
        .where(
          and(
            eq(enrollments.userId, userId),
            eq(enrollments.courseId, courseRow.id),
            isNull(enrollments.deletedAt),
          ),
        )
        .limit(1);

      const enrollmentStatus = allCompleted || progressPercent === 100 ? 'completed' : 'active';
      if (existingEnrollment) {
        await db
          .update(enrollments)
          .set({ progressPercent, status: enrollmentStatus })
          .where(eq(enrollments.id, existingEnrollment.id));
      } else {
        await db.insert(enrollments).values({
          userId,
          courseId: courseRow.id,
          progressPercent,
          status: enrollmentStatus,
        });
      }

      return {
        lessonId,
        watchedSeconds: nextWatched,
        lastPositionSeconds: nextLastPos,
        lessonProgressPercent: computeLessonCoveragePercent(
          nextWatched,
          effectiveDuration,
          nextCompleted,
        ),
        isCompleted: nextCompleted,
        progressPercent,
        recorded: true,
      };
    },
  );

  typed.get(
    '/:courseId/lessons/:lessonId/playback',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Get a signed playback URL (HLS or MP4) for a lesson video',
        security: [{ bearerAuth: [] }],
        params: z.object({
          courseId: z.string().min(1),
          lessonId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            provider: z.enum(['local', 'bunny', 'external']).nullable(),
            streamType: z.enum(['hls', 'mp4']).nullable(),
            playbackUrl: z.string().nullable(),
            expiresAt: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { courseId, lessonId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select()
        .from(courses)
        .where(and(whereKey, eq(courses.status, 'published'), isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      if (!canOpenContent(request.authUser, courseRow.minRoleRank)) {
        throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this course');
      }

      const [lessonRow] = await db
        .select({
          id: lessons.id,
          publicId: lessons.publicId,
          moduleId: lessons.moduleId,
          videoProviderId: lessons.videoProviderId,
          isFreePreview: lessons.isFreePreview,
        })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(lessons.publicId, lessonId),
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        )
        .limit(1);

      if (!lessonRow) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found');
      }

      const canBypass = request.authUser.permissions.includes('admin:access');
      await assertModuleUnlockedForUser(
        lessonRow.moduleId,
        courseRow.minRoleRank,
        request.authUser.userId,
        canBypass,
        courseRow.metadata?.accessDurationDays,
      );
      if (
        !canBypass &&
        (await isPreviousLessonIncomplete(courseRow.id, lessonRow.id, request.authUser.userId))
      ) {
        throw new AppError(
          403,
          'LESSON_LOCKED',
          'Complete the previous lesson to 100% to unlock this lesson',
        );
      }

      const apiBaseUrl = `${request.protocol}://${request.headers.host ?? 'localhost:4000'}`;
      const playback = await getLessonPlayback(lessonRow.videoProviderId, {
        lessonPublicId: lessonRow.publicId,
        apiBaseUrl,
      });
      if (!playback) {
        return {
          provider: null,
          streamType: null,
          playbackUrl: null,
          expiresAt: null,
        };
      }

      return playback;
    },
  );

  typed.post(
    '/:courseId/lessons/:lessonId/video-upload',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Initialize a direct lesson video upload (Bunny Stream TUS or local MinIO PUT)',
        security: [{ bearerAuth: [] }],
        params: z.object({
          courseId: z.string().min(1),
          lessonId: z.string().uuid(),
        }),
        body: z.object({
          filename: z.string().min(1).max(200),
          contentType: z.string().regex(/^video\/[a-zA-Z0-9.+-]+$/, 'Must be a video MIME type'),
        }),
        response: {
          200: z.object({
            provider: z.enum(['local', 'bunny']),
            method: z.enum(['PUT', 'TUS']),
            uploadUrl: z.string(),
            videoProviderId: z.string(),
            headers: z.record(z.string(), z.string()),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { courseId, lessonId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select({ id: courses.id, minRoleRank: courses.minRoleRank, metadata: courses.metadata })
        .from(courses)
        .where(and(whereKey, isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      const [lessonRow] = await db
        .select({
          id: lessons.id,
          publicId: lessons.publicId,
          moduleId: lessons.moduleId,
          title: lessons.title,
        })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(lessons.publicId, lessonId),
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        )
        .limit(1);

      if (!lessonRow) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found');
      }

      const canBypass = request.authUser.permissions.includes('admin:access');
      await assertModuleUnlockedForUser(
        lessonRow.moduleId,
        courseRow.minRoleRank,
        request.authUser.userId,
        canBypass,
        courseRow.metadata?.accessDurationDays,
      );
      if (
        !canBypass &&
        (await isPreviousLessonIncomplete(courseRow.id, lessonRow.id, request.authUser.userId))
      ) {
        throw new AppError(
          403,
          'LESSON_LOCKED',
          'Complete the previous lesson to 100% to unlock this lesson',
        );
      }

      const init = await initLessonVideoUpload({
        lessonPublicId: lessonRow.publicId,
        title: lessonRow.title,
        filename: request.body.filename,
        contentType: request.body.contentType,
      });

      return init;
    },
  );

  typed.post(
    '/:courseId/lessons/:lessonId/video-confirm',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Confirm completed lesson video upload and transcode to HLS in local mode',
        security: [{ bearerAuth: [] }],
        params: z.object({
          courseId: z.string().min(1),
          lessonId: z.string().uuid(),
        }),
        body: z.object({
          videoProviderId: z.string().min(1).max(500),
        }),
        response: {
          200: z.object({
            videoProviderId: z.string(),
            streamType: z.enum(['hls', 'mp4']),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { courseId, lessonId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select({ id: courses.id, minRoleRank: courses.minRoleRank, metadata: courses.metadata })
        .from(courses)
        .where(and(whereKey, isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      const [lessonRow] = await db
        .select({ id: lessons.id, publicId: lessons.publicId, moduleId: lessons.moduleId })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(lessons.publicId, lessonId),
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        )
        .limit(1);

      if (!lessonRow) {
        throw new AppError(404, 'NOT_FOUND', 'Lesson not found');
      }

      const canBypass = request.authUser.permissions.includes('admin:access');
      await assertModuleUnlockedForUser(
        lessonRow.moduleId,
        courseRow.minRoleRank,
        request.authUser.userId,
        canBypass,
        courseRow.metadata?.accessDurationDays,
      );
      if (
        !canBypass &&
        (await isPreviousLessonIncomplete(courseRow.id, lessonRow.id, request.authUser.userId))
      ) {
        throw new AppError(
          403,
          'LESSON_LOCKED',
          'Complete the previous lesson to 100% to unlock this lesson',
        );
      }

      const initialVideoProviderId = request.body.videoProviderId;
      await db
        .update(lessons)
        .set({ videoProviderId: initialVideoProviderId })
        .where(eq(lessons.id, lessonRow.id));

      if (
        getVideoStreamProvider() === 'local' &&
        !initialVideoProviderId.toLowerCase().endsWith('.m3u8')
      ) {
        void transcodeLocalVideoToHls({
          lessonPublicId: lessonRow.publicId,
          sourceKey: initialVideoProviderId,
        })
          .then(async (hlsKey) => {
            if (hlsKey !== initialVideoProviderId) {
              await db
                .update(lessons)
                .set({ videoProviderId: hlsKey })
                .where(eq(lessons.id, lessonRow.id));
            }
          })
          .catch((err) => {
            request.log.warn({ err }, 'Background local HLS transcode failed');
          });
      }

      const streamType: 'hls' | 'mp4' =
        getVideoStreamProvider() === 'bunny' ||
        initialVideoProviderId.toLowerCase().endsWith('.m3u8')
          ? 'hls'
          : 'mp4';

      return {
        videoProviderId: initialVideoProviderId,
        streamType,
      };
    },
  );

  typed.get(
    '/local-hls/:lessonId/:file',
    {
      schema: {
        tags: ['Courses'],
        summary: 'Serve HMAC-signed local HLS playlist with presigned MinIO segment URLs',
        params: z.object({
          lessonId: z.string().uuid(),
          file: z.string().min(1),
        }),
        querystring: z.object({
          exp: z.coerce.number().int(),
          sig: z.string().min(1),
        }),
      },
    },
    async (request, reply) => {
      const { lessonId, file } = request.params;
      const { exp, sig } = request.query;

      if (!verifyLocalHlsSignature(lessonId, file, exp, sig)) {
        throw new AppError(403, 'FORBIDDEN', 'Invalid or expired HLS signature');
      }

      const apiBaseUrl = `${request.protocol}://${request.headers.host ?? 'localhost:4000'}`;
      const manifest = await getLocalHlsManifest({
        lessonPublicId: lessonId,
        file,
        apiBaseUrl,
      });

      return reply.type('application/vnd.apple.mpegurl').send(manifest);
    },
  );
  typed.get(
    '/:courseId/progress',
    {
      preHandler: [requireAuth, requirePermission('progress:read:all')],
      schema: {
        tags: ['Courses'],
        summary: "List every learner's progress in a course, for moderation",
        security: [{ bearerAuth: [] }],
        params: z.object({ courseId: z.string().min(1) }),
        response: {
          200: z.object({
            course: z.object({
              id: z.string().uuid(),
              title: z.string(),
              lessonCount: z.number().int(),
            }),
            learners: z.array(
              z.object({
                userId: z.string().uuid(),
                username: z.string(),
                email: z.string(),
                firstName: z.string().nullable(),
                lastName: z.string().nullable(),
                progressPercent: z.number().int(),
                status: z.string(),
                lessonsCompleted: z.number().int(),
                lastActivityAt: z.string().nullable(),
                currentLesson: z
                  .object({
                    id: z.string().uuid(),
                    title: z.string(),
                    moduleTitle: z.string(),
                    percent: z.number().int(),
                  })
                  .nullable(),
                lessons: z.array(
                  z.object({
                    id: z.string().uuid(),
                    title: z.string(),
                    moduleTitle: z.string(),
                    percent: z.number().int(),
                    isCompleted: z.boolean(),
                    watchedSeconds: z.number().int(),
                  }),
                ),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const { courseId } = request.params;
      const whereKey = UUID_RE.test(courseId)
        ? eq(courses.publicId, courseId)
        : eq(courses.slug, courseId);

      const [courseRow] = await db
        .select({ id: courses.id, publicId: courses.publicId, title: courses.title })
        .from(courses)
        .where(and(whereKey, isNull(courses.deletedAt)))
        .limit(1);

      if (!courseRow) {
        throw new AppError(404, 'NOT_FOUND', 'Course not found');
      }

      // Every lesson of the course, in order, so a learner who has watched
      // nothing still shows the full list rather than an empty one.
      const courseLessons = await db
        .select({
          id: lessons.id,
          publicId: lessons.publicId,
          title: lessons.title,
          durationSeconds: lessons.durationSeconds,
          moduleTitle: modules.title,
        })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(
          and(
            eq(modules.courseId, courseRow.id),
            isNull(lessons.deletedAt),
            isNull(modules.deletedAt),
          ),
        )
        .orderBy(asc(modules.position), asc(lessons.position), asc(lessons.id));

      const lessonIds = courseLessons.map((l) => l.id);

      // Staff are excluded by role kind rather than by name, and their rows are
      // left in place — someone who studied here before being given a staff
      // role keeps that history, it simply stops being counted.
      const enrolled = await db
        .select({
          userId: users.id,
          publicId: users.publicId,
          username: users.username,
          email: users.email,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
          progressPercent: enrollments.progressPercent,
          status: enrollments.status,
        })
        .from(enrollments)
        .innerJoin(users, and(eq(users.id, enrollments.userId), isNull(users.deletedAt)))
        .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
        .where(
          and(
            eq(enrollments.courseId, courseRow.id),
            isNull(enrollments.deletedAt),
            notExists(
              db
                .select({ one: sql`1` })
                .from(userRoles)
                .innerJoin(
                  roles,
                  and(
                    eq(roles.id, userRoles.roleId),
                    eq(roles.kind, 'staff'),
                    isNull(roles.deletedAt),
                  ),
                )
                .where(and(eq(userRoles.userId, users.id), isNull(userRoles.deletedAt))),
            ),
          ),
        )
        .orderBy(desc(enrollments.progressPercent), asc(users.username));

      const userIds = enrolled.map((e) => e.userId);
      const progressRows =
        userIds.length > 0 && lessonIds.length > 0
          ? await db
              .select({
                userId: lessonProgress.userId,
                lessonId: lessonProgress.lessonId,
                watchedSeconds: lessonProgress.watchedSeconds,
                isCompleted: lessonProgress.isCompleted,
                updatedAt: lessonProgress.updatedAt,
              })
              .from(lessonProgress)
              .where(
                and(
                  inArray(lessonProgress.userId, userIds),
                  inArray(lessonProgress.lessonId, lessonIds),
                  isNull(lessonProgress.deletedAt),
                ),
              )
          : [];

      const byUser = new Map<number, Map<number, (typeof progressRows)[number]>>();
      for (const row of progressRows) {
        let perLesson = byUser.get(row.userId);
        if (!perLesson) {
          perLesson = new Map();
          byUser.set(row.userId, perLesson);
        }
        perLesson.set(row.lessonId, row);
      }

      const learners = enrolled.map((e) => {
        const perLesson = byUser.get(e.userId) ?? new Map();
        let lessonsCompleted = 0;
        let lastActivityAt: Date | null = null;

        const lessonRows = courseLessons.map((l) => {
          const p = perLesson.get(l.id);
          const isCompleted = p?.isCompleted ?? false;
          if (isCompleted) lessonsCompleted += 1;
          if (p?.updatedAt && (!lastActivityAt || p.updatedAt > lastActivityAt)) {
            lastActivityAt = p.updatedAt;
          }
          return {
            id: l.publicId,
            title: l.title,
            moduleTitle: l.moduleTitle,
            percent: computeLessonCoveragePercent(
              p?.watchedSeconds ?? 0,
              l.durationSeconds ?? 0,
              isCompleted,
            ),
            isCompleted,
            watchedSeconds: p?.watchedSeconds ?? 0,
          };
        });

        // Where they are now: the first lesson not finished. Finished
        // everything, and there is no current lesson rather than a misleading
        // pointer at the last one.
        const current = lessonRows.find((l) => !l.isCompleted) ?? null;

        return {
          userId: e.publicId,
          username: e.username,
          email: e.email,
          firstName: e.firstName ?? null,
          lastName: e.lastName ?? null,
          progressPercent: e.progressPercent,
          status: e.status,
          lessonsCompleted,
          lastActivityAt: lastActivityAt ? (lastActivityAt as Date).toISOString() : null,
          currentLesson: current
            ? {
                id: current.id,
                title: current.title,
                moduleTitle: current.moduleTitle,
                percent: current.percent,
              }
            : null,
          lessons: lessonRows,
        };
      });

      return {
        course: {
          id: courseRow.publicId,
          title: courseRow.title,
          lessonCount: courseLessons.length,
        },
        learners,
      };
    },
  );
}
