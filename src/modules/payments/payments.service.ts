import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import Razorpay from 'razorpay';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { paymentOrders, plans, roles, userProfiles, userRoles, users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { getPreferenceString } from '../config/config.service.js';
import { sendTemplatedEmail } from '../mail/mail.service.js';
import { createAndBroadcastNotifications } from '../notifications/notifications.service.js';

let cachedRazorpay: Razorpay | null = null;

export function getRazorpayClient(): Razorpay {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      'Razorpay keys are not configured on this server',
    );
  }
  if (!cachedRazorpay) {
    cachedRazorpay = new Razorpay({
      key_id: env.RAZORPAY_KEY_ID,
      key_secret: env.RAZORPAY_KEY_SECRET,
    });
  }
  return cachedRazorpay;
}

export function verifyRazorpayCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${params.orderId}|${params.paymentId}`)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(params.signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(rawBody: string, signature: string): boolean {
  if (!env.RAZORPAY_WEBHOOK_SECRET) return false;
  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function formatInrAmount(paise: number): string {
  const rupees = Math.round(paise / 100);
  return `₹${rupees.toLocaleString('en-IN')}/-`;
}

export async function fulfillPaidOrder(params: {
  providerOrderId: string;
  providerPaymentId: string;
  providerSignature?: string;
}): Promise<{ unlockedRoleSlug: string; planName: string; alreadyPaid: boolean }> {
  const [row] = await db
    .select({
      order: paymentOrders,
      plan: plans,
      roleSlug: roles.slug,
      userEmail: users.email,
      username: users.username,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(paymentOrders)
    .innerJoin(plans, eq(paymentOrders.planId, plans.id))
    .innerJoin(roles, eq(plans.roleId, roles.id))
    .innerJoin(users, eq(paymentOrders.userId, users.id))
    .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
    .where(
      and(
        eq(paymentOrders.providerOrderId, params.providerOrderId),
        isNull(paymentOrders.deletedAt),
      ),
    )
    .limit(1);

  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Payment order not found');
  }

  if (row.order.status === 'paid') {
    return {
      unlockedRoleSlug: row.roleSlug,
      planName: row.plan.name,
      alreadyPaid: true,
    };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(paymentOrders)
      .set({
        status: 'paid',
        providerPaymentId: params.providerPaymentId,
        providerSignature: params.providerSignature ?? row.order.providerSignature,
        paidAt: new Date(),
      })
      .where(eq(paymentOrders.id, row.order.id));

    await tx
      .insert(userRoles)
      .values({
        userId: row.order.userId,
        roleId: row.plan.roleId,
      })
      .onConflictDoNothing();
  });

  await createAndBroadcastNotifications([
    {
      userId: row.order.userId,
      type: 'system',
      title: `${row.plan.name} Unlocked`,
      body: `Your payment of ${formatInrAmount(row.order.amountPaise)} is confirmed. Courses and community channels for ${row.plan.name} are now unlocked.`,
      linkPath: '/courses',
    },
  ]);

  const studentName =
    [row.firstName, row.lastName].filter(Boolean).join(' ').trim() || row.username;

  void (async () => {
    const templateKey = await getPreferenceString(
      'purchase_email_template_key',
      'email_purchase_success',
    );
    await sendTemplatedEmail({
      to: row.userEmail,
      templateKey,
      variables: {
        student_name: studentName,
        program_name: row.plan.name,
        amount_paid: formatInrAmount(row.order.amountPaise),
        included_items: row.plan.features.join(', ') || row.plan.billingLabel,
        start_date: 'Starts Immediately',
        cta_url: `${env.APP_PUBLIC_URL}/courses`,
        cta_label: 'Open Courses',
      },
    });
  })().catch((err) => {
    console.warn('Purchase confirmation email failed:', err);
  });

  return {
    unlockedRoleSlug: row.roleSlug,
    planName: row.plan.name,
    alreadyPaid: false,
  };
}
