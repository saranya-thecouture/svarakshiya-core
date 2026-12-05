import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { courses, enrollments, modules } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';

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
  art: z.enum(['kurti', 'vault', 'blouse', 'sleeve', 'tape', 'boutique', 'collar']),
  badge: z.string().optional(),
  isNew: z.boolean().optional(),
  price: z.string().optional(),
  mentor: z.string().optional(),
  update: z.object({ tag: z.string().optional(), text: z.string() }).optional(),
});

export async function coursesRoutes(app: FastifyInstance): Promise<void> {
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
      const courseRows = await db
        .select()
        .from(courses)
        .where(
          and(
            eq(courses.status, 'published'),
            lte(courses.minRoleRank, maxRank),
            isNull(courses.deletedAt),
          ),
        )
        .orderBy(asc(courses.minRoleRank), asc(courses.id));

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

      const items = courseRows.map((c) => {
        const meta = c.metadata;
        const enr = enrollmentByCourse.get(c.id);
        let uiStatus: 'available' | 'in-progress' | 'completed' | 'expired' = 'available';
        if (enr?.status === 'completed') uiStatus = 'completed';
        else if (enr?.status === 'expired') uiStatus = 'expired';
        else if (enr && enr.progressPercent > 0) uiStatus = 'in-progress';

        return {
          id: c.publicId,
          slug: c.slug,
          title: c.title,
          minRoleRank: c.minRoleRank,
          status: uiStatus,
          progress: enr?.progressPercent,
          structure: meta?.structure ?? '',
          modules: modulesByCourse.get(c.id) ?? [],
          duration: meta?.duration ?? '1 - 3 hours (Live Masterclass)',
          program: meta?.program ?? 'Pattern Drafting Foundation Bundle [Demo]',
          cta: uiStatus === 'in-progress' ? 'Continue' : (meta?.cta ?? 'Start Learning'),
          action: uiStatus === 'in-progress' ? ('continue' as const) : (meta?.action ?? 'start'),
          art: meta?.art ?? 'kurti',
          badge: meta?.badge,
          isNew: meta?.isNew,
          price: meta?.price,
          mentor: meta?.mentor,
          update: meta?.update,
        };
      });

      return { courses: items, maxRank };
    },
  );
}
