/**
 * Course progress maths, shared by the learner routes and the admin routes.
 *
 * `enrollments.progress_percent` is a CACHE of what these functions compute
 * from `lesson_progress`. It used to be written in exactly one place — when a
 * learner recorded progress — so editing a course left every enrolled learner's
 * cached figure frozen against a lesson set that no longer existed: the course
 * card said 29% while every lesson inside said 0%.
 *
 * Anything that changes which lessons a course has, or how long they are, must
 * call `recomputeCourseEnrollmentRollups`.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../../db/schema.js';
import { enrollments, lessonProgress, lessons, modules } from '../../db/schema.js';

/**
 * Any drizzle client over this schema. Taken as a parameter rather than
 * imported so the one-off repair script can run with only DATABASE_URL set,
 * without the API's full env validation.
 */
export type ProgressDb = NodePgDatabase<typeof schema>;

export interface CoverageItem {
  durationSeconds: number;
  watchedSeconds: number;
  isCompleted: boolean;
}

/** One lesson's percentage. A lesson with no duration is all-or-nothing. */
export function computeLessonCoveragePercent(
  watchedSeconds: number,
  durationSeconds: number,
  isCompleted: boolean,
): number {
  if (durationSeconds > 0) {
    return Math.min(100, Math.round((watchedSeconds / durationSeconds) * 100));
  }
  return isCompleted ? 100 : 0;
}

/**
 * A course or module percentage: duration-weighted across the lessons that have
 * a duration, so a 60-minute lesson counts for more than a 2-minute one. Where
 * no lesson has a duration it falls back to the plain average.
 */
export function computeAggregateCoveragePercent(items: CoverageItem[]): number {
  if (items.length === 0) return 0;
  let totalDuration = 0;
  let totalWatched = 0;
  for (const item of items) {
    if (item.durationSeconds > 0) {
      totalDuration += item.durationSeconds;
      totalWatched += Math.min(item.durationSeconds, Math.max(0, item.watchedSeconds));
    }
  }
  if (totalDuration > 0) {
    return Math.min(100, Math.round((totalWatched / totalDuration) * 100));
  }
  const avg =
    items.reduce(
      (sum, item) =>
        sum +
        computeLessonCoveragePercent(item.watchedSeconds, item.durationSeconds, item.isCompleted),
      0,
    ) / items.length;
  return Math.round(avg);
}

export interface RollupResult {
  enrollmentsChecked: number;
  enrollmentsUpdated: number;
}

/**
 * Rebuild `enrollments.progress_percent` and `status` for every learner enrolled
 * in a course, from the lessons it has right now.
 *
 * Only writes rows whose value actually changed. Progress recorded against
 * lessons that have since been soft-deleted is left untouched in
 * `lesson_progress` — it is simply not counted, because those lessons are no
 * longer part of the course.
 */
export async function recomputeCourseEnrollmentRollups(
  db: ProgressDb,
  courseId: number,
): Promise<RollupResult> {
  const enrolled = await db
    .select({
      id: enrollments.id,
      userId: enrollments.userId,
      progressPercent: enrollments.progressPercent,
      status: enrollments.status,
    })
    .from(enrollments)
    .where(and(eq(enrollments.courseId, courseId), isNull(enrollments.deletedAt)));

  if (enrolled.length === 0) {
    return { enrollmentsChecked: 0, enrollmentsUpdated: 0 };
  }

  const courseLessons = await db
    .select({ id: lessons.id, durationSeconds: lessons.durationSeconds })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(
      and(eq(modules.courseId, courseId), isNull(lessons.deletedAt), isNull(modules.deletedAt)),
    );

  const lessonIds = courseLessons.map((l) => l.id);
  const progressRows =
    lessonIds.length > 0
      ? await db
          .select({
            userId: lessonProgress.userId,
            lessonId: lessonProgress.lessonId,
            watchedSeconds: lessonProgress.watchedSeconds,
            isCompleted: lessonProgress.isCompleted,
          })
          .from(lessonProgress)
          .where(
            and(
              inArray(lessonProgress.lessonId, lessonIds),
              inArray(
                lessonProgress.userId,
                enrolled.map((e) => e.userId),
              ),
              isNull(lessonProgress.deletedAt),
            ),
          )
      : [];

  const byUser = new Map<number, Map<number, { watchedSeconds: number; isCompleted: boolean }>>();
  for (const row of progressRows) {
    let forUser = byUser.get(row.userId);
    if (!forUser) {
      forUser = new Map();
      byUser.set(row.userId, forUser);
    }
    forUser.set(row.lessonId, {
      watchedSeconds: row.watchedSeconds,
      isCompleted: row.isCompleted,
    });
  }

  let updated = 0;
  for (const enrollment of enrolled) {
    const forUser = byUser.get(enrollment.userId);
    const items: CoverageItem[] = courseLessons.map((l) => {
      const p = forUser?.get(l.id);
      return {
        durationSeconds: l.durationSeconds,
        watchedSeconds: p?.watchedSeconds ?? 0,
        isCompleted: p?.isCompleted ?? false,
      };
    });

    const progressPercent = computeAggregateCoveragePercent(items);
    const allCompleted = items.length > 0 && items.every((item) => item.isCompleted);
    const status = allCompleted || progressPercent === 100 ? 'completed' : 'active';

    if (enrollment.progressPercent === progressPercent && enrollment.status === status) {
      continue;
    }

    await db
      .update(enrollments)
      .set({ progressPercent, status })
      .where(eq(enrollments.id, enrollment.id));
    updated += 1;
  }

  return { enrollmentsChecked: enrolled.length, enrollmentsUpdated: updated };
}

/** Resolve the course a module belongs to, for admin routes keyed by module. */
export async function findCourseIdForModule(
  db: ProgressDb,
  moduleId: number,
): Promise<number | null> {
  const [row] = await db
    .select({ courseId: modules.courseId })
    .from(modules)
    .where(eq(modules.id, moduleId))
    .limit(1);
  return row?.courseId ?? null;
}

/** Resolve the course a lesson belongs to. */
export async function findCourseIdForLesson(
  db: ProgressDb,
  lessonId: number,
): Promise<number | null> {
  const [row] = await db
    .select({ courseId: modules.courseId })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(lessons.id, lessonId))
    .limit(1);
  return row?.courseId ?? null;
}
