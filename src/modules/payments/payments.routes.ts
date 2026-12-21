import crypto from 'node:crypto';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { courses, paymentOrders, plans, roles } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import {
  fulfillPaidOrder,
  getRazorpayClient,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
} from './payments.service.js';

const planItemSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  roleSlug: z.string(),
  rank: z.number().int(),
  pricePaise: z.number().int(),
  currency: z.string(),
  billingLabel: z.string(),
  features: z.array(z.string()),
});

export async function paymentsRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/plans',
    {
      schema: {
        tags: ['Payments'],
        summary: 'List active membership plans and Razorpay checkout config',
        response: {
          200: z.object({
            razorpayKeyId: z.string().nullable(),
            isConfigured: z.boolean(),
            plans: z.array(planItemSchema),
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
        .where(and(eq(plans.isActive, true), isNull(plans.deletedAt), isNull(roles.deletedAt)))
        .orderBy(asc(plans.sortOrder), asc(roles.rank));

      return {
        razorpayKeyId: env.RAZORPAY_KEY_ID ?? null,
        isConfigured: Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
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
        })),
      };
    },
  );

  typed.get(
    '/my-orders',
    {
      preHandler: requireAuth,
      schema: {
        tags: ['Payments'],
        summary: 'List payment orders for the authenticated user',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            orders: z.array(
              z.object({
                id: z.string().uuid(),
                planName: z.string(),
                planSlug: z.string(),
                providerOrderId: z.string(),
                providerPaymentId: z.string().nullable(),
                amountPaise: z.number().int(),
                currency: z.string(),
                status: z.enum(['created', 'paid', 'failed']),
                paidAt: z.string().nullable(),
                createdAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const rows = await db
        .select({
          order: paymentOrders,
          planName: plans.name,
          planSlug: plans.slug,
        })
        .from(paymentOrders)
        .innerJoin(plans, eq(paymentOrders.planId, plans.id))
        .where(
          and(eq(paymentOrders.userId, request.authUser!.userId), isNull(paymentOrders.deletedAt)),
        )
        .orderBy(desc(paymentOrders.createdAt));

      return {
        orders: rows.map((r) => ({
          id: r.order.publicId,
          planName: r.planName,
          planSlug: r.planSlug,
          providerOrderId: r.order.providerOrderId,
          providerPaymentId: r.order.providerPaymentId,
          amountPaise: r.order.amountPaise,
          currency: r.order.currency,
          status: r.order.status,
          paidAt: r.order.paidAt ? r.order.paidAt.toISOString() : null,
          createdAt: r.order.createdAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/orders',
    {
      preHandler: requireAuth,
      schema: {
        tags: ['Payments'],
        summary: 'Create a Razorpay order for a membership plan',
        security: [{ bearerAuth: [] }],
        body: z.object({
          planSlug: z.string().min(1),
          courseId: z.string().uuid().optional(),
        }),
        response: {
          201: z.object({
            orderId: z.string(),
            amountPaise: z.number().int(),
            currency: z.string(),
            razorpayKeyId: z.string(),
            planName: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const razorpay = getRazorpayClient();
      const [planRow] = await db
        .select()
        .from(plans)
        .where(
          and(
            eq(plans.slug, request.body.planSlug),
            eq(plans.isActive, true),
            isNull(plans.deletedAt),
          ),
        )
        .limit(1);

      if (!planRow) {
        throw new AppError(404, 'PLAN_NOT_FOUND', 'Selected membership plan was not found');
      }

      let resolvedCourseId: number | null = null;
      if (request.body.courseId) {
        const [courseRow] = await db
          .select({ id: courses.id })
          .from(courses)
          .where(and(eq(courses.publicId, request.body.courseId), isNull(courses.deletedAt)))
          .limit(1);
        resolvedCourseId = courseRow?.id ?? null;
      }

      const receipt = `svk_${request.authUser!.userId}_${crypto.randomBytes(4).toString('hex')}`;
      const rzpOrder = await razorpay.orders.create({
        amount: planRow.pricePaise,
        currency: planRow.currency,
        receipt,
        notes: {
          userId: String(request.authUser!.userId),
          planSlug: planRow.slug,
        },
      });

      await db.insert(paymentOrders).values({
        userId: request.authUser!.userId,
        planId: planRow.id,
        courseId: resolvedCourseId,
        provider: 'razorpay',
        providerOrderId: rzpOrder.id,
        amountPaise: planRow.pricePaise,
        currency: planRow.currency,
        status: 'created',
        receipt,
      });

      return reply.status(201).send({
        orderId: rzpOrder.id,
        amountPaise: planRow.pricePaise,
        currency: planRow.currency,
        razorpayKeyId: env.RAZORPAY_KEY_ID!,
        planName: planRow.name,
      });
    },
  );

  typed.post(
    '/verify',
    {
      preHandler: requireAuth,
      schema: {
        tags: ['Payments'],
        summary: 'Verify Razorpay Checkout payment signature and unlock membership tier',
        security: [{ bearerAuth: [] }],
        body: z.object({
          razorpayOrderId: z.string().min(1),
          razorpayPaymentId: z.string().min(1),
          razorpaySignature: z.string().min(1),
        }),
        response: {
          200: z.object({
            ok: z.boolean(),
            unlockedRoleSlug: z.string(),
            planName: z.string(),
            alreadyPaid: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const valid = verifyRazorpayCheckoutSignature({
        orderId: request.body.razorpayOrderId,
        paymentId: request.body.razorpayPaymentId,
        signature: request.body.razorpaySignature,
      });
      if (!valid) {
        throw new AppError(400, 'INVALID_SIGNATURE', 'Razorpay payment signature check failed');
      }

      const [existing] = await db
        .select({ userId: paymentOrders.userId })
        .from(paymentOrders)
        .where(eq(paymentOrders.providerOrderId, request.body.razorpayOrderId))
        .limit(1);

      if (!existing || existing.userId !== request.authUser!.userId) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Payment order not found for this user');
      }

      const result = await fulfillPaidOrder({
        providerOrderId: request.body.razorpayOrderId,
        providerPaymentId: request.body.razorpayPaymentId,
        providerSignature: request.body.razorpaySignature,
      });

      return { ok: true, ...result };
    },
  );

  typed.post(
    '/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Razorpay server-to-server webhook handler',
        response: {
          200: z.object({ received: z.boolean() }),
        },
      },
    },
    async (request) => {
      const sig = request.headers['x-razorpay-signature'];
      const signature = typeof sig === 'string' ? sig : '';
      const rawBody = JSON.stringify(request.body ?? {});

      if (env.RAZORPAY_WEBHOOK_SECRET && !verifyRazorpayWebhookSignature(rawBody, signature)) {
        throw new AppError(400, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid Razorpay webhook signature');
      }

      const payload = request.body as {
        event?: string;
        payload?: {
          payment?: { entity?: { id?: string; order_id?: string } };
        };
      };

      const eventName = payload.event ?? '';
      const paymentEntity = payload.payload?.payment?.entity;
      if (
        (eventName === 'payment.captured' || eventName === 'order.paid') &&
        paymentEntity?.order_id &&
        paymentEntity.id
      ) {
        await fulfillPaidOrder({
          providerOrderId: paymentEntity.order_id,
          providerPaymentId: paymentEntity.id,
        }).catch((err) => {
          request.log.warn({ err }, 'Webhook fulfillPaidOrder skipped');
        });
      }

      return { received: true };
    },
  );
}
