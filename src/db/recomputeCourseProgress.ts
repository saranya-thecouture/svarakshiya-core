/**
 * One-off repair: rebuild enrollments.progress_percent for every course.
 *
 *   bun run db:recompute:course-progress
 *
 * Until now that column was written only when a learner recorded progress, so
 * editing a course left every enrolled learner's cached figure frozen against a
 * lesson set that no longer existed — the course card showing 29% while every
 * lesson inside showed 0%. The admin routes now refresh it on every content
 * change; this corrects the rows that drifted before that was true.
 *
 * Idempotent, and it only writes rows whose value actually changed. It never
 * touches lesson_progress, so no learner's watch history is altered.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { recomputeCourseEnrollmentRollups } from '../modules/courses/courses.progress.js';
import { courses, enrollments } from './schema.js';
import { db, pool } from './seedDb.js';

async function recomputeCourseProgress(): Promise<void> {
  const allCourses = await db
    .select({ id: courses.id, slug: courses.slug })
    .from(courses)
    .where(isNull(courses.deletedAt));

  console.log(`Recomputing progress rollups across ${allCourses.length} course(s).\n`);

  let totalChecked = 0;
  let totalUpdated = 0;

  for (const course of allCourses) {
    const before = await db
      .select({ userId: enrollments.userId, progressPercent: enrollments.progressPercent })
      .from(enrollments)
      .where(and(eq(enrollments.courseId, course.id), isNull(enrollments.deletedAt)));

    const result = await recomputeCourseEnrollmentRollups(db, course.id);
    totalChecked += result.enrollmentsChecked;
    totalUpdated += result.enrollmentsUpdated;

    if (result.enrollmentsUpdated === 0) {
      console.log(`  ${course.slug}: ${result.enrollmentsChecked} enrolment(s), no change`);
      continue;
    }

    const after = await db
      .select({ userId: enrollments.userId, progressPercent: enrollments.progressPercent })
      .from(enrollments)
      .where(and(eq(enrollments.courseId, course.id), isNull(enrollments.deletedAt)));
    const afterByUser = new Map(after.map((row) => [row.userId, row.progressPercent]));

    console.log(`  ${course.slug}: ${result.enrollmentsUpdated} corrected`);
    for (const row of before) {
      const now = afterByUser.get(row.userId);
      if (now !== undefined && now !== row.progressPercent) {
        console.log(`      user ${row.userId}: ${row.progressPercent}% -> ${now}%`);
      }
    }
  }

  console.log(`\nChecked ${totalChecked} enrolment(s), corrected ${totalUpdated}.`);
}

recomputeCourseProgress()
  .catch((error) => {
    console.error('recomputeCourseProgress failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
