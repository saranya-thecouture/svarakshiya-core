import { and, asc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { plans, roles } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';

export async function adminPlansRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/plans',
    {
      schema: {
        tags: ['Admin Plans'],
        summary: 'List all membership plans for pricing management',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            plans: z.array(
              z.object({
                id: z.string().uuid(),
                slug: z.string(),
                name: z.string(),
                roleSlug: z.string(),
                rank: z.number().int(),
                pricePaise: z.number().int(),
                currency: z.string(),
                billingLabel: z.string(),
                features: z.array(z.string()),
                isActive: z.boolean(),
                sortOrder: z.number().int(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      const rows = await db
        .select({
          plan: plans,
          roleSlug: roles.slug,
          rank: roles.rank,
        })
        .from(plans)
        .innerJoin(roles, eq(plans.roleId, roles.id))
        .where(and(isNull(plans.deletedAt), isNull(roles.deletedAt)))
        .orderBy(asc(plans.sortOrder), asc(roles.rank));

      return {
        plans: rows.map((r) => ({
          id: r.plan.publicId,
          slug: r.plan.slug,
          name: r.plan.name,
          roleSlug: r.roleSlug,
          rank: r.rank,
          pricePaise: r.plan.pricePaise,
          currency: r.plan.currency,
          billingLabel: r.plan.billingLabel,
          features: r.plan.features ?? [],
          isActive: r.plan.isActive,
          sortOrder: r.plan.sortOrder,
        })),
      };
    },
  );

  typed.patch(
    '/plans/:planId',
    {
      schema: {
        tags: ['Admin Plans'],
        summary: 'Update membership plan pricing or details',
        security: [{ bearerAuth: [] }],
        params: z.object({ planId: z.string().uuid() }),
        body: z.object({
          name: z.string().trim().min(2).max(120).optional(),
          pricePaise: z.number().int().min(100).optional(),
          billingLabel: z.string().trim().min(1).max(80).optional(),
          features: z.array(z.string().trim().min(1)).optional(),
          isActive: z.boolean().optional(),
        }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: plans.id })
        .from(plans)
        .where(and(eq(plans.publicId, request.params.planId), isNull(plans.deletedAt)))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Plan not found');
      }

      await db
        .update(plans)
        .set({
          ...(request.body.name !== undefined ? { name: request.body.name } : {}),
          ...(request.body.pricePaise !== undefined ? { pricePaise: request.body.pricePaise } : {}),
          ...(request.body.billingLabel !== undefined
            ? { billingLabel: request.body.billingLabel }
            : {}),
          ...(request.body.features !== undefined ? { features: request.body.features } : {}),
          ...(request.body.isActive !== undefined ? { isActive: request.body.isActive } : {}),
        })
        .where(eq(plans.id, existing.id));

      return { ok: true };
    },
  );
}
