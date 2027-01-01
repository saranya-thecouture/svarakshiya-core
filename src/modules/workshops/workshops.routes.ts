import crypto from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import {
  programInterests,
  programRoles,
  programs,
  roles,
  users,
  workshopRegistrations,
  paymentAuditLog,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { sendTemplatedEmail } from '../mail/mail.service.js';
import { grantProgramAccess } from './program-access.service.js';
import { phoneSchema } from '../../lib/phone.js';

/** 'open' takes payment; 'closed' collects interest instead. */
type RegistrationMode = 'open' | 'closed';

function toMode(value: string): RegistrationMode {
  return value === 'open' ? 'open' : 'closed';
}

/**
 * A programme as the public pages need it. Reading this from the table is
 * what lets Admin change a price or close registrations without a deploy.
 * Missing or inactive is a 404 rather than a default: a page quoting a price
 * nobody configured would be worse than one that says the offering is gone.
 */
async function getWorkshopCatalogEntry(program: string) {
  const [row] = await db
    .select()
    .from(programs)
    .where(and(eq(programs.slug, program), isNull(programs.deletedAt)))
    .limit(1);

  if (!row || !row.isActive) {
    throw new AppError(404, 'PROGRAM_NOT_FOUND', 'No such programme is open for registration');
  }

  const amountInr = Math.floor(row.pricePaise / 100);
  return {
    title: row.title,
    amountInr,
    priceDisplay: `₹${amountInr.toLocaleString('en-IN')}/-`,
    registrationMode: toMode(row.registrationMode),
    passPrefix: row.passPrefix,
  };
}

function verifyHmacSha256(payload: string | Buffer, secret: string, signature: string): boolean {
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buildPassId(registrationId: number, prefix: string): string {
  return `${prefix}-${String(1000 + registrationId)}`;
}

/**
 * The prefix set for this programme, falling back to the house one. A pass is
 * issued at the moment money lands, so a missing programme row must not be
 * what stops it: the payment is real either way.
 */
async function passPrefixFor(program: string): Promise<string> {
  const [row] = await db
    .select({ passPrefix: programs.passPrefix })
    .from(programs)
    .where(and(eq(programs.slug, program), isNull(programs.deletedAt)))
    .limit(1);
  return row?.passPrefix ?? 'SVK';
}

async function recordPaymentAuditLog(entry: {
  userId?: number | null;
  registrationId?: number | null;
  source?: string;
  action: string;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
  httpStatus?: number | null;
  requestJson?: Record<string, unknown> | null;
  responseJson?: Record<string, unknown> | null;
}): Promise<void> {
  try {
    await db.insert(paymentAuditLog).values({
      userId: entry.userId ?? null,
      registrationId: entry.registrationId ?? null,
      source: entry.source ?? 'razor_payment',
      action: entry.action,
      razorpayOrderId: entry.razorpayOrderId ?? null,
      razorpayPaymentId: entry.razorpayPaymentId ?? null,
      httpStatus: entry.httpStatus ?? null,
      requestJson: entry.requestJson ?? null,
      responseJson: entry.responseJson ?? null,
    });
  } catch (err) {
    console.error('[payment_audit_log] failed to write audit log:', err);
  }
}

async function markRegistrationPaid(
  reg: typeof workshopRegistrations.$inferSelect,
  razorpayPaymentId: string,
) {
  if (reg.status === 'paid' && reg.passId) {
    return reg;
  }

  const passId = reg.passId ?? buildPassId(reg.id, await passPrefixFor(reg.program));
  const paidAt = reg.paidAt ?? new Date();

  const [updated] = await db
    .update(workshopRegistrations)
    .set({
      status: 'paid',
      razorpayPaymentId,
      passId,
      paidAt,
      failureReason: null,
    })
    .where(and(eq(workshopRegistrations.id, reg.id), ne(workshopRegistrations.status, 'paid')))
    .returning();

  if (!updated) {
    const [current] = await db
      .select()
      .from(workshopRegistrations)
      .where(eq(workshopRegistrations.id, reg.id))
      .limit(1);
    return current ?? reg;
  }

  // What the money bought. Before the email, so the confirmation is only sent
  // once access actually exists; a failure here leaves the seat paid and
  // audited, which an operator can put right, rather than promising access
  // that never arrived.
  const grant = await grantProgramAccess(updated).catch((err: unknown) => {
    console.error('[workshops] failed to grant programme access:', err);
    return null;
  });

  await recordPaymentAuditLog({
    userId: grant?.userId ?? null,
    registrationId: reg.id,
    action: 'program_access_granted',
    razorpayPaymentId,
    responseJson: grant
      ? {
          createdAccount: grant.createdAccount,
          grantedRoleSlugs: grant.grantedRoleSlugs,
          skipped: grant.skipped ?? null,
        }
      : { failed: true },
  });

  void sendTemplatedEmail({
    to: reg.email,
    templateKey: 'email_workshop_confirmed',
    variables: {
      student_name: reg.fullName,
      program_name: reg.programTitle,
      pass_id: passId,
      amount_paid: `₹${reg.amountInr.toLocaleString('en-IN')}/-`,
      payment_id: razorpayPaymentId,
      whatsapp: reg.whatsapp,
      cta_url: env.WORKSHOP_WHATSAPP_URL || env.APP_PUBLIC_URL,
      cta_label: env.WORKSHOP_WHATSAPP_URL
        ? 'Join Official WhatsApp Community'
        : 'Open Learning Portal',
    },
  }).catch((err) => {
    console.error('[workshops] failed to send confirmation email:', err);
  });

  return updated;
}

const RECONCILE_MIN_AGE_MS = 5 * 60 * 1000;
const RECONCILE_EXPIRE_AGE_MS = 30 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
let reconcileInProgress = false;

interface RazorpayPaymentEntity {
  id: string;
  status: string;
  error_description?: string | null;
}

export async function reconcilePendingWorkshopRegistrations(): Promise<{
  checked: number;
  paid: number;
  failed: number;
  expired: number;
}> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET || reconcileInProgress) {
    return { checked: 0, paid: 0, failed: 0, expired: 0 };
  }

  reconcileInProgress = true;
  let checked = 0;
  let paid = 0;
  let failed = 0;
  let expired = 0;

  try {
    const minAgeCutoff = new Date(Date.now() - RECONCILE_MIN_AGE_MS);
    const pendingRows = await db
      .select()
      .from(workshopRegistrations)
      .where(
        and(
          eq(workshopRegistrations.status, 'pending'),
          isNotNull(workshopRegistrations.razorpayOrderId),
          lt(workshopRegistrations.createdAt, minAgeCutoff),
          isNull(workshopRegistrations.deletedAt),
        ),
      )
      .limit(50);

    const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString(
      'base64',
    );

    for (const reg of pendingRows) {
      if (!reg.razorpayOrderId) continue;
      checked += 1;

      try {
        const res = await fetch(
          `https://api.razorpay.com/v1/orders/${encodeURIComponent(reg.razorpayOrderId)}/payments`,
          { headers: { Authorization: `Basic ${authHeader}` } },
        );
        const rawText = await res.text();
        let data: { items?: RazorpayPaymentEntity[] } = {};
        try {
          data = JSON.parse(rawText) as { items?: RazorpayPaymentEntity[] };
        } catch {
          data = {};
        }

        await recordPaymentAuditLog({
          registrationId: reg.id,
          source: 'razor_payment',
          action: 'reconcile',
          razorpayOrderId: reg.razorpayOrderId,
          httpStatus: res.status,
          requestJson: { orderId: reg.razorpayOrderId },
          responseJson: data as unknown as Record<string, unknown>,
        });

        if (!res.ok) continue;

        const items = data.items ?? [];
        const captured = items.find((p) => p.status === 'captured');
        if (captured) {
          await markRegistrationPaid(reg, captured.id);
          paid += 1;
          continue;
        }

        if (items.some((p) => p.status === 'authorized')) {
          continue;
        }

        if (Date.now() - reg.createdAt.getTime() >= RECONCILE_EXPIRE_AGE_MS) {
          const failedPayment = items.find((p) => p.status === 'failed');
          const nextStatus = failedPayment ? 'failed' : 'expired';
          const reason =
            failedPayment?.error_description ||
            (failedPayment ? 'Payment failed' : 'Order expired without payment');

          const [closed] = await db
            .update(workshopRegistrations)
            .set({ status: nextStatus, failureReason: reason })
            .where(
              and(
                eq(workshopRegistrations.id, reg.id),
                eq(workshopRegistrations.status, 'pending'),
              ),
            )
            .returning({ id: workshopRegistrations.id });

          if (closed) {
            if (nextStatus === 'failed') failed += 1;
            else expired += 1;
          }
        }
      } catch {
        // Skip transient network error for this row; next cycle will retry.
      }
    }
  } finally {
    reconcileInProgress = false;
  }

  return { checked, paid, failed, expired };
}

export function startWorkshopReconciliationJob(logger: FastifyBaseLogger): () => void {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return () => {};
  }

  const timer = setInterval(() => {
    void reconcilePendingWorkshopRegistrations()
      .then((summary) => {
        if (summary.checked > 0) {
          logger.info({ summary }, 'Workshop Razorpay reconciliation completed');
        }
      })
      .catch((err) => {
        logger.error({ err }, 'Workshop Razorpay reconciliation failed');
      });
  }, RECONCILE_INTERVAL_MS);
  timer.unref();

  return () => clearInterval(timer);
}

export async function workshopsRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/pricing',
    {
      schema: {
        tags: ['Workshops'],
        summary: 'Get live workshop pricing configured by Admin',
      },
    },
    async () => {
      const rows = await db
        .select()
        .from(programs)
        .where(and(eq(programs.isActive, true), isNull(programs.deletedAt)))
        .orderBy(programs.sortOrder, programs.id);

      const catalogue: Record<string, unknown> = {};
      for (const row of rows) {
        const amountInr = Math.floor(row.pricePaise / 100);
        catalogue[row.slug] = {
          title: row.title,
          amountInr,
          priceDisplay: `₹${amountInr.toLocaleString('en-IN')}/-`,
          registrationMode: toMode(row.registrationMode),
          mrpInr: row.mrpPaise === null ? null : Math.floor(row.mrpPaise / 100),
        };
      }
      return { programs: catalogue };
    },
  );

  typed.post(
    '/create-order',
    {
      schema: {
        tags: ['Workshops'],
        summary: 'Create a public workshop registration lead and Razorpay order',
        body: z.object({
          program: z.string().trim().min(1).max(120),
          fullName: z.string().trim().min(2).max(120),
          email: z
            .string()
            .trim()
            .email()
            .transform((v) => v.toLowerCase()),
          whatsapp: phoneSchema,
          skillLevel: z.enum(['Beginner', 'Intermediate', 'Advanced']),
        }),
      },
    },
    async (request) => {
      const { program, fullName, email, whatsapp, skillLevel } = request.body;

      // What is being asked for comes first. Whether this server can take a
      // card is our problem; a programme that is not open is the answer to
      // the request either way, and saying so does not depend on our keys.
      const catalog = await getWorkshopCatalogEntry(program);
      if (catalog.registrationMode !== 'open') {
        throw new AppError(
          409,
          'REGISTRATION_CLOSED',
          'Registration for this programme is not open. Please register your interest instead.',
        );
      }

      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        throw new AppError(
          503,
          'RAZORPAY_NOT_CONFIGURED',
          'Razorpay is not configured on the server',
        );
      }

      const amountInPaise = catalog.amountInr * 100;
      const receipt = `ws_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString(
        'base64',
      );
      const rzpOrderPayload = {
        amount: amountInPaise,
        currency: 'INR',
        receipt,
        notes: {
          program,
          programTitle: catalog.title,
          fullName,
          email,
          whatsapp,
          skillLevel,
        },
      };

      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(rzpOrderPayload),
      });

      const rzpRawText = await rzpRes.text();
      let rzpParsed: Record<string, unknown> = {};
      try {
        rzpParsed = JSON.parse(rzpRawText) as Record<string, unknown>;
      } catch {
        rzpParsed = { raw: rzpRawText };
      }

      if (!rzpRes.ok) {
        request.log.error(
          { status: rzpRes.status, errText: rzpRawText },
          'Razorpay order creation failed',
        );
        await recordPaymentAuditLog({
          source: 'razor_payment',
          action: 'create_order',
          httpStatus: rzpRes.status,
          requestJson: rzpOrderPayload,
          responseJson: rzpParsed,
        });
        throw new AppError(
          502,
          'RAZORPAY_ORDER_FAILED',
          'Unable to initialize Razorpay payment order. Please try again.',
        );
      }

      const rzpOrder = rzpParsed as { id: string; amount: number; currency: string };

      const [created] = await db
        .insert(workshopRegistrations)
        .values({
          program,
          programTitle: catalog.title,
          fullName,
          email,
          whatsapp,
          skillLevel,
          amountInr: catalog.amountInr,
          razorpayOrderId: rzpOrder.id,
          status: 'pending',
        })
        .returning({ id: workshopRegistrations.id, publicId: workshopRegistrations.publicId });

      await recordPaymentAuditLog({
        registrationId: created!.id,
        source: 'razor_payment',
        action: 'create_order',
        razorpayOrderId: rzpOrder.id,
        httpStatus: rzpRes.status,
        requestJson: rzpOrderPayload,
        responseJson: rzpParsed,
      });

      return {
        registrationId: created!.publicId,
        orderId: rzpOrder.id,
        amountInPaise: rzpOrder.amount,
        currency: rzpOrder.currency,
        keyId: env.RAZORPAY_KEY_ID,
        programTitle: catalog.title,
      };
    },
  );

  typed.post(
    '/verify',
    {
      schema: {
        tags: ['Workshops'],
        summary: 'Verify Razorpay payment signature and confirm workshop registration',
        body: z.object({
          registrationId: z.string().uuid(),
          razorpayOrderId: z.string().min(1),
          razorpayPaymentId: z.string().min(1),
          razorpaySignature: z.string().min(1),
        }),
      },
    },
    async (request) => {
      if (!env.RAZORPAY_KEY_SECRET) {
        throw new AppError(
          503,
          'RAZORPAY_NOT_CONFIGURED',
          'Razorpay is not configured on the server',
        );
      }

      const { registrationId, razorpayOrderId, razorpayPaymentId, razorpaySignature } =
        request.body;

      const [reg] = await db
        .select()
        .from(workshopRegistrations)
        .where(
          and(
            eq(workshopRegistrations.publicId, registrationId),
            isNull(workshopRegistrations.deletedAt),
          ),
        )
        .limit(1);

      if (!reg || reg.razorpayOrderId !== razorpayOrderId) {
        throw new AppError(404, 'NOT_FOUND', 'Registration order not found');
      }

      const valid = verifyHmacSha256(
        `${razorpayOrderId}|${razorpayPaymentId}`,
        env.RAZORPAY_KEY_SECRET,
        razorpaySignature,
      );
      if (!valid) {
        await db
          .update(workshopRegistrations)
          .set({ status: 'failed', failureReason: 'Invalid payment signature' })
          .where(eq(workshopRegistrations.id, reg.id));
        await recordPaymentAuditLog({
          registrationId: reg.id,
          source: 'razor_payment',
          action: 'verify',
          razorpayOrderId,
          razorpayPaymentId,
          httpStatus: 400,
          requestJson: { registrationId, razorpayOrderId, razorpayPaymentId },
          responseJson: { verified: false, error: 'INVALID_SIGNATURE' },
        });
        throw new AppError(400, 'INVALID_SIGNATURE', 'Payment signature verification failed');
      }

      const updated = await markRegistrationPaid(reg, razorpayPaymentId);

      await recordPaymentAuditLog({
        registrationId: reg.id,
        source: 'razor_payment',
        action: 'verify',
        razorpayOrderId,
        razorpayPaymentId,
        httpStatus: 200,
        requestJson: { registrationId, razorpayOrderId, razorpayPaymentId },
        responseJson: { verified: true, passId: updated.passId, status: updated.status },
      });

      return {
        verified: true,
        passId: updated.passId!,
        programTitle: updated.programTitle,
        email: updated.email,
        whatsapp: updated.whatsapp,
        whatsappGroupUrl: env.WORKSHOP_WHATSAPP_URL ?? null,
      };
    },
  );

  typed.post(
    '/mark-failed',
    {
      schema: {
        tags: ['Workshops'],
        summary: 'Record failed or cancelled Razorpay checkout attempt',
        body: z.object({
          registrationId: z.string().uuid(),
          reason: z.string().max(300).optional(),
        }),
      },
    },
    async (request) => {
      const [reg] = await db
        .select()
        .from(workshopRegistrations)
        .where(
          and(
            eq(workshopRegistrations.publicId, request.body.registrationId),
            isNull(workshopRegistrations.deletedAt),
          ),
        )
        .limit(1);

      if (reg && reg.status !== 'paid') {
        await db
          .update(workshopRegistrations)
          .set({
            status: 'failed',
            failureReason: request.body.reason ?? 'Payment cancelled or failed',
          })
          .where(eq(workshopRegistrations.id, reg.id));
        await recordPaymentAuditLog({
          registrationId: reg.id,
          source: 'razor_payment',
          action: 'mark_failed',
          razorpayOrderId: reg.razorpayOrderId,
          httpStatus: 200,
          requestJson: {
            registrationId: request.body.registrationId,
            reason: request.body.reason ?? null,
          },
          responseJson: { status: 'failed' },
        });
      }

      return { ok: true };
    },
  );

  // Scoped raw-body parser for Razorpay webhook signature verification
  app.register(async (webhookScope) => {
    webhookScope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_req, body, done) => {
        done(null, body);
      },
    );

    webhookScope.post('/webhook', async (request, reply) => {
      if (!env.RAZORPAY_WEBHOOK_SECRET) {
        return reply.code(503).send({ error: 'Webhook secret not configured' });
      }

      const signatureHeader = request.headers['x-razorpay-signature'];
      const signature = typeof signatureHeader === 'string' ? signatureHeader : '';
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(JSON.stringify(request.body ?? {}));

      if (!signature || !verifyHmacSha256(rawBody, env.RAZORPAY_WEBHOOK_SECRET, signature)) {
        return reply.code(400).send({ error: 'Invalid webhook signature' });
      }

      const payload = JSON.parse(rawBody.toString('utf8')) as {
        event?: string;
        payload?: {
          payment?: {
            entity?: {
              id?: string;
              order_id?: string;
              // Razorpay's own account of why it failed. Four fields rather
              // than one: `description` is for a human, `reason` and `code`
              // are stable enough to group by, and `step` says how far the
              // payer got — which is what tells a follow-up call apart from
              // "their bank declined" and "they never finished entering OTP".
              error_code?: string;
              error_description?: string;
              error_reason?: string;
              error_source?: string;
              error_step?: string;
              method?: string;
            };
          };
          order?: { entity?: { id?: string } };
        };
      };

      if (payload.event === 'payment.captured' || payload.event === 'order.paid') {
        const orderId =
          payload.payload?.payment?.entity?.order_id ?? payload.payload?.order?.entity?.id;
        const paymentId = payload.payload?.payment?.entity?.id ?? 'webhook';
        let regId: number | null = null;
        let passId: string | null = null;
        if (orderId) {
          const [reg] = await db
            .select()
            .from(workshopRegistrations)
            .where(
              and(
                eq(workshopRegistrations.razorpayOrderId, orderId),
                isNull(workshopRegistrations.deletedAt),
              ),
            )
            .limit(1);
          if (reg) {
            regId = reg.id;
            const updated = await markRegistrationPaid(reg, paymentId);
            passId = updated.passId ?? null;
          }
        }
        await recordPaymentAuditLog({
          registrationId: regId,
          source: 'razor_payment',
          action: 'webhook',
          razorpayOrderId: orderId ?? null,
          razorpayPaymentId: paymentId,
          httpStatus: 200,
          requestJson: payload as unknown as Record<string, unknown>,
          responseJson: { received: true, passId },
        });
      } else if (payload.event === 'payment.failed') {
        // The browser already reports this through /mark-failed, but only if it
        // survives long enough to make the call. A closed tab, a dead network or
        // a phone that slept lose it. This is the same truth from Razorpay's
        // side, so a failed attempt is recorded either way.
        const entity = payload.payload?.payment?.entity;
        const orderId = entity?.order_id ?? null;
        const paymentId = entity?.id ?? null;

        const reason =
          entity?.error_description ??
          entity?.error_reason ??
          entity?.error_code ??
          'Payment failed at Razorpay';

        let regId: number | null = null;
        if (orderId) {
          const [reg] = await db
            .select()
            .from(workshopRegistrations)
            .where(
              and(
                eq(workshopRegistrations.razorpayOrderId, orderId),
                isNull(workshopRegistrations.deletedAt),
              ),
            )
            .limit(1);

          // Never walk back a paid seat. A retry after a first failed attempt
          // can deliver the events out of order, and the money is what counts.
          if (reg && reg.status !== 'paid') {
            regId = reg.id;
            await db
              .update(workshopRegistrations)
              .set({
                status: 'failed',
                failureReason: reason.slice(0, 300),
                razorpayPaymentId: paymentId ?? reg.razorpayPaymentId,
              })
              .where(eq(workshopRegistrations.id, reg.id));
          } else if (reg) {
            regId = reg.id;
          }
        }

        await recordPaymentAuditLog({
          registrationId: regId,
          source: 'razor_payment',
          action: 'webhook_payment_failed',
          razorpayOrderId: orderId,
          razorpayPaymentId: paymentId,
          httpStatus: 200,
          requestJson: payload as unknown as Record<string, unknown>,
          responseJson: {
            received: true,
            reason,
            errorCode: entity?.error_code ?? null,
            errorReason: entity?.error_reason ?? null,
            errorSource: entity?.error_source ?? null,
            errorStep: entity?.error_step ?? null,
            method: entity?.method ?? null,
            matchedRegistration: regId !== null,
          },
        });
      } else {
        await recordPaymentAuditLog({
          source: 'razor_payment',
          action: 'webhook',
          httpStatus: 200,
          requestJson: payload as unknown as Record<string, unknown>,
          responseJson: { received: true, ignoredEvent: payload.event ?? null },
        });
      }

      return { received: true };
    });
  });
}

/**
 * Somebody asking to be told about a future session, rather than buying a seat
 * in one that is already scheduled. No payment, no account: see the note on
 * `programInterests` in the schema for why this must not mint a user.
 */
export async function programInterestRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/interest',
    {
      // Public and unauthenticated, so it needs its own ceiling. Generous
      // enough that a classroom behind one address is never turned away —
      // every limit here is per IP and a whole cohort can share one.
      config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
      schema: {
        tags: ['Workshops'],
        summary: 'Register interest in a future session of a programme',
        body: z.object({
          program: z.string().trim().min(1).max(120),
          fullName: z.string().trim().min(2).max(120),
          email: z
            .string()
            .trim()
            .email()
            .transform((v) => v.toLowerCase()),
          whatsapp: phoneSchema,
          skillLevel: z.enum(['Beginner', 'Intermediate', 'Advanced']).optional(),
          source: z.string().trim().max(120).optional(),
        }),
      },
    },
    async (request) => {
      const { program, fullName, email, whatsapp, skillLevel, source } = request.body;
      const catalog = await getWorkshopCatalogEntry(program);

      // Attribute to an account when the address already has one. We never
      // create one: registration would then reject this person with
      // EMAIL_EXISTS and they would have no password to sign in with.
      const [existingUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, email), isNull(users.deletedAt)))
        .limit(1);

      const [alreadyInterested] = await db
        .select({ id: programInterests.id })
        .from(programInterests)
        .where(
          and(
            eq(programInterests.program, program),
            eq(programInterests.email, email),
            isNull(programInterests.deletedAt),
          ),
        )
        .limit(1);

      if (alreadyInterested) {
        // Asking twice is not an error, and telling somebody "you already did
        // this" helps nobody. Refresh what they told us and answer the same way.
        await db
          .update(programInterests)
          .set({
            fullName,
            whatsapp,
            skillLevel: skillLevel ?? null,
            source: source ?? null,
            userId: existingUser?.id ?? null,
            programTitle: catalog.title,
          })
          .where(eq(programInterests.id, alreadyInterested.id));
      } else {
        await db.insert(programInterests).values({
          program,
          programTitle: catalog.title,
          fullName,
          email,
          whatsapp,
          skillLevel: skillLevel ?? null,
          source: source ?? null,
          userId: existingUser?.id ?? null,
        });
      }

      request.log.info({ program, hasAccount: Boolean(existingUser) }, 'programme interest noted');

      return { ok: true, programTitle: catalog.title };
    },
  );
}

const programBodySchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9-]+$/, 'Use lower-case letters, numbers and hyphens'),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullish(),
  priceInr: z.number().int().min(1).max(10_000_000),
  mrpInr: z.number().int().min(1).max(10_000_000).nullish(),
  registrationMode: z.enum(['open', 'closed']),
  passPrefix: z
    .string()
    .trim()
    .min(1)
    .max(12)
    .regex(/^[A-Z0-9]+$/, 'Use capital letters and numbers'),
  accessDurationDays: z.number().int().min(1).max(36_500).nullish(),
  isActive: z.boolean(),
  /** Role slugs a paid registration grants. Empty means the purchase grants nothing. */
  roleSlugs: z.array(z.string().trim().min(1).max(60)).max(20),
});

/** The roles a programme grants, by slug, for the rows Admin lists. */
async function roleSlugsByProgram(): Promise<Map<number, string[]>> {
  const rows = await db
    .select({ programId: programRoles.programId, slug: roles.slug })
    .from(programRoles)
    .innerJoin(roles, eq(roles.id, programRoles.roleId))
    .where(and(isNull(programRoles.deletedAt), isNull(roles.deletedAt)));

  const out = new Map<number, string[]>();
  for (const r of rows) {
    out.set(r.programId, [...(out.get(r.programId) ?? []), r.slug]);
  }
  return out;
}

/**
 * Replaces what a programme grants. Rewriting the set rather than diffing it
 * keeps Admin the single answer to 'what does buying this give you', which is
 * the whole point of putting it on one screen.
 */
async function setProgramRoles(programId: number, roleSlugs: string[]): Promise<void> {
  const wanted = [...new Set(roleSlugs)];
  const found = wanted.length
    ? await db
        .select({ id: roles.id, slug: roles.slug })
        .from(roles)
        .where(and(inArray(roles.slug, wanted), isNull(roles.deletedAt)))
    : [];

  const missing = wanted.filter((slug) => !found.some((r) => r.slug === slug));
  if (missing.length) {
    throw new AppError(400, 'ROLE_NOT_FOUND', `No such role: ${missing.join(', ')}`);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(programRoles)
      .set({ deletedAt: new Date() })
      .where(and(eq(programRoles.programId, programId), isNull(programRoles.deletedAt)));

    if (found.length) {
      await tx.insert(programRoles).values(found.map((r) => ({ programId, roleId: r.id })));
    }
  });
}

export async function adminWorkshopsRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/programs',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List registration sets, their pricing and what they grant',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const [rows, grants] = await Promise.all([
        db
          .select()
          .from(programs)
          .where(isNull(programs.deletedAt))
          .orderBy(programs.sortOrder, programs.id),
        roleSlugsByProgram(),
      ]);

      return {
        programs: rows.map((p) => ({
          id: p.publicId,
          slug: p.slug,
          title: p.title,
          description: p.description,
          priceInr: Math.floor(p.pricePaise / 100),
          mrpInr: p.mrpPaise === null ? null : Math.floor(p.mrpPaise / 100),
          registrationMode: toMode(p.registrationMode),
          passPrefix: p.passPrefix,
          accessDurationDays: p.accessDurationDays,
          isActive: p.isActive,
          roleSlugs: grants.get(p.id) ?? [],
          createdAt: p.createdAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/programs',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Create a registration set',
        security: [{ bearerAuth: [] }],
        body: programBodySchema,
      },
    },
    async (request, reply) => {
      const b = request.body;

      const [clash] = await db
        .select({ id: programs.id })
        .from(programs)
        .where(and(eq(programs.slug, b.slug), isNull(programs.deletedAt)))
        .limit(1);
      if (clash) {
        throw new AppError(409, 'PROGRAM_SLUG_EXISTS', 'A programme with this slug already exists');
      }

      const [created] = await db
        .insert(programs)
        .values({
          slug: b.slug,
          title: b.title,
          description: b.description ?? null,
          kind: 'workshop',
          pricePaise: b.priceInr * 100,
          mrpPaise: b.mrpInr == null ? null : b.mrpInr * 100,
          registrationMode: b.registrationMode,
          passPrefix: b.passPrefix,
          accessDurationDays: b.accessDurationDays ?? null,
          isActive: b.isActive,
        })
        .returning({ id: programs.id, publicId: programs.publicId });

      if (!created) {
        throw new AppError(500, 'PROGRAM_CREATE_FAILED', 'Failed to create the programme');
      }

      await setProgramRoles(created.id, b.roleSlugs);
      return reply.code(201).send({ id: created.publicId });
    },
  );

  typed.patch(
    '/programs/:id',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Update a registration set and what it grants',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: programBodySchema,
      },
    },
    async (request) => {
      const b = request.body;

      const [existing] = await db
        .select({ id: programs.id })
        .from(programs)
        .where(and(eq(programs.publicId, request.params.id), isNull(programs.deletedAt)))
        .limit(1);
      if (!existing) {
        throw new AppError(404, 'PROGRAM_NOT_FOUND', 'No such programme');
      }

      const [slugClash] = await db
        .select({ id: programs.id })
        .from(programs)
        .where(and(eq(programs.slug, b.slug), isNull(programs.deletedAt)))
        .limit(1);
      if (slugClash && slugClash.id !== existing.id) {
        throw new AppError(409, 'PROGRAM_SLUG_EXISTS', 'Another programme already uses this slug');
      }

      await db
        .update(programs)
        .set({
          slug: b.slug,
          title: b.title,
          description: b.description ?? null,
          pricePaise: b.priceInr * 100,
          mrpPaise: b.mrpInr == null ? null : b.mrpInr * 100,
          registrationMode: b.registrationMode,
          passPrefix: b.passPrefix,
          accessDurationDays: b.accessDurationDays ?? null,
          isActive: b.isActive,
        })
        .where(eq(programs.id, existing.id));

      await setProgramRoles(existing.id, b.roleSlugs);
      return { updated: true as const };
    },
  );

  typed.get(
    '/registrations',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List workshop registrations and Razorpay payment statuses',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await db
        .select()
        .from(workshopRegistrations)
        .where(isNull(workshopRegistrations.deletedAt))
        .orderBy(desc(workshopRegistrations.createdAt));

      return {
        registrations: rows.map((r) => ({
          id: r.publicId,
          program: r.program,
          programTitle: r.programTitle,
          fullName: r.fullName,
          email: r.email,
          whatsapp: r.whatsapp,
          skillLevel: r.skillLevel,
          amountInr: r.amountInr,
          razorpayOrderId: r.razorpayOrderId,
          razorpayPaymentId: r.razorpayPaymentId,
          status: r.status,
          /** A paid seat that did not become an account is worth chasing. */
          hasAccount: r.userId !== null,
          passId: r.passId,
          failureReason: r.failureReason,
          paidAt: r.paidAt?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );

  typed.get(
    '/interests',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List people who asked to hear about a future session',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await db
        .select()
        .from(programInterests)
        .where(isNull(programInterests.deletedAt))
        .orderBy(desc(programInterests.createdAt));

      return {
        interests: rows.map((r) => ({
          id: r.publicId,
          program: r.program,
          programTitle: r.programTitle,
          fullName: r.fullName,
          email: r.email,
          whatsapp: r.whatsapp,
          skillLevel: r.skillLevel,
          // True when this address already belongs to an account, so you can
          // tell a new lead from an existing learner wanting the next session.
          hasAccount: r.userId !== null,
          source: r.source,
          contactedAt: r.contactedAt?.toISOString() ?? null,
          notes: r.notes,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/reconcile',
    {
      schema: {
        tags: ['Admin'],
        summary: 'Reconcile pending workshop orders with Razorpay API',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => reconcilePendingWorkshopRegistrations(),
  );

  typed.get(
    '/audit-logs',
    {
      schema: {
        tags: ['Admin'],
        summary: 'List recent Razorpay payment audit logs',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await db
        .select()
        .from(paymentAuditLog)
        .orderBy(desc(paymentAuditLog.createdAt))
        .limit(100);

      return {
        logs: rows.map((l) => ({
          id: l.publicId,
          userId: l.userId,
          registrationId: l.registrationId,
          source: l.source,
          action: l.action,
          razorpayOrderId: l.razorpayOrderId,
          razorpayPaymentId: l.razorpayPaymentId,
          httpStatus: l.httpStatus,
          requestJson: l.requestJson,
          responseJson: l.responseJson,
          createdAt: l.createdAt.toISOString(),
        })),
      };
    },
  );
}
