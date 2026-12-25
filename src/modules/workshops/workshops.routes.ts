import crypto from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { BRAND_NAME } from '../../config/brand.js';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { workshopRegistrations } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { getPreferenceString } from '../config/config.service.js';
import { sendMail } from '../mail/mail.service.js';

const WORKSHOP_CATALOG = {
  '3-hour-kurti-masterclass': {
    title: '3-Hour Live Kurti Pattern Making Masterclass',
    defaultAmountInr: 199,
    preferenceKey: 'workshop_kurti_price_inr',
  },
  '2-day-blouse-masterclass': {
    title: '2-Day Live Blouse Masterclass: Deep Neck – 3-Dart Choli Blouse',
    defaultAmountInr: 1999,
    preferenceKey: 'workshop_blouse_price_inr',
  },
} as const;

type ProgramSlug = keyof typeof WORKSHOP_CATALOG;

async function getWorkshopCatalogEntry(program: ProgramSlug) {
  const entry = WORKSHOP_CATALOG[program];
  const raw = await getPreferenceString(entry.preferenceKey, String(entry.defaultAmountInr));
  const parsed = Math.floor(Number(raw));
  const amountInr = Number.isFinite(parsed) && parsed >= 1 ? parsed : entry.defaultAmountInr;
  return {
    title: entry.title,
    amountInr,
    priceDisplay: `₹${amountInr.toLocaleString('en-IN')}/-`,
  };
}

function verifyHmacSha256(payload: string | Buffer, secret: string, signature: string): boolean {
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buildPassId(registrationId: number): string {
  return `SVK-${String(1000 + registrationId)}`;
}

async function markRegistrationPaid(
  reg: typeof workshopRegistrations.$inferSelect,
  razorpayPaymentId: string,
) {
  if (reg.status === 'paid' && reg.passId) {
    return reg;
  }

  const passId = reg.passId ?? buildPassId(reg.id);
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

  const waLine = env.WORKSHOP_WHATSAPP_URL
    ? `\nJoin Official Student WhatsApp Community: ${env.WORKSHOP_WHATSAPP_URL}\n`
    : '';
  const waHtml = env.WORKSHOP_WHATSAPP_URL
    ? `<p style="margin:16px 0;"><a href="${env.WORKSHOP_WHATSAPP_URL}" style="display:inline-block;background:#059669;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;">Join Official WhatsApp Community</a></p>`
    : '';

  void sendMail({
    to: reg.email,
    subject: `Enrollment Confirmed — ${reg.programTitle} (${passId})`,
    text: `Hi ${reg.fullName},\n\nYour seat for ${reg.programTitle} is confirmed!\n\nPass ID: ${passId}\nAmount Paid: ₹${reg.amountInr}\nRazorpay Payment ID: ${razorpayPaymentId}\nWhatsApp: ${reg.whatsapp}${waLine}\nThe live session joining link will be shared prior to the session.\n\nWarm regards,\n${BRAND_NAME}`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#292524;">
      <h2 style="color:#4D112A;">Welcome to ${BRAND_NAME}!</h2>
      <p>Hi <strong>${reg.fullName}</strong>, your seat for <strong>${reg.programTitle}</strong> is officially confirmed.</p>
      <div style="background:#FAF7F2;border:1px solid #E7DFD5;border-radius:12px;padding:16px;margin:16px 0;">
        <p style="margin:4px 0;"><strong>Pass ID:</strong> ${passId}</p>
        <p style="margin:4px 0;"><strong>Amount Paid:</strong> ₹${reg.amountInr}</p>
        <p style="margin:4px 0;"><strong>Razorpay Payment ID:</strong> ${razorpayPaymentId}</p>
        <p style="margin:4px 0;"><strong>WhatsApp:</strong> ${reg.whatsapp}</p>
      </div>
      ${waHtml}
      <p style="font-size:13px;color:#57534E;">The live Zoom joining link will be shared prior to the session.</p>
    </div>`,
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
        if (!res.ok) continue;

        const data = (await res.json()) as { items?: RazorpayPaymentEntity[] };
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
      const [kurti, blouse] = await Promise.all([
        getWorkshopCatalogEntry('3-hour-kurti-masterclass'),
        getWorkshopCatalogEntry('2-day-blouse-masterclass'),
      ]);
      return {
        programs: {
          '3-hour-kurti-masterclass': kurti,
          '2-day-blouse-masterclass': blouse,
        },
      };
    },
  );

  typed.post(
    '/create-order',
    {
      schema: {
        tags: ['Workshops'],
        summary: 'Create a public workshop registration lead and Razorpay order',
        body: z.object({
          program: z.enum(['3-hour-kurti-masterclass', '2-day-blouse-masterclass']),
          fullName: z.string().trim().min(2).max(120),
          email: z
            .string()
            .trim()
            .email()
            .transform((v) => v.toLowerCase()),
          whatsapp: z.string().trim().min(6).max(24),
          skillLevel: z.enum(['Beginner', 'Intermediate', 'Advanced']),
        }),
      },
    },
    async (request) => {
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        throw new AppError(
          503,
          'RAZORPAY_NOT_CONFIGURED',
          'Razorpay is not configured on the server',
        );
      }

      const { program, fullName, email, whatsapp, skillLevel } = request.body;
      const catalog = await getWorkshopCatalogEntry(program as ProgramSlug);
      const amountInPaise = catalog.amountInr * 100;
      const receipt = `ws_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString(
        'base64',
      );
      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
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
        }),
      });

      if (!rzpRes.ok) {
        const errText = await rzpRes.text();
        request.log.error({ status: rzpRes.status, errText }, 'Razorpay order creation failed');
        throw new AppError(
          502,
          'RAZORPAY_ORDER_FAILED',
          'Unable to initialize Razorpay payment order. Please try again.',
        );
      }

      const rzpOrder = (await rzpRes.json()) as { id: string; amount: number; currency: string };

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
        .returning({ publicId: workshopRegistrations.publicId });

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
        throw new AppError(400, 'INVALID_SIGNATURE', 'Payment signature verification failed');
      }

      const updated = await markRegistrationPaid(reg, razorpayPaymentId);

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
          payment?: { entity?: { id?: string; order_id?: string } };
          order?: { entity?: { id?: string } };
        };
      };

      if (payload.event === 'payment.captured' || payload.event === 'order.paid') {
        const orderId =
          payload.payload?.payment?.entity?.order_id ?? payload.payload?.order?.entity?.id;
        const paymentId = payload.payload?.payment?.entity?.id ?? 'webhook';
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
            await markRegistrationPaid(reg, paymentId);
          }
        }
      }

      return { received: true };
    });
  });
}

export async function adminWorkshopsRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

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
          passId: r.passId,
          failureReason: r.failureReason,
          paidAt: r.paidAt?.toISOString() ?? null,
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
}
