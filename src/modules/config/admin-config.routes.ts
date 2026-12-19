import { and, asc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { appPreferences, featureFlags, templates, userProfiles, users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import { sendTemplatedEmail } from '../mail/mail.service.js';
import { invalidateConfigCache } from './config.service.js';

const KEY_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;

const flagItemSchema = z.object({
  id: z.number().int(),
  key: z.string(),
  value: z.string(),
  valueType: z.enum(['boolean', 'string', 'number', 'json']),
  description: z.string().nullable(),
  updatedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const prefItemSchema = z.object({
  id: z.number().int(),
  key: z.string(),
  value: z.string(),
  valueType: z.enum(['string', 'number', 'boolean', 'json', 'template_key']),
  description: z.string().nullable(),
  updatedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const templateItemSchema = z.object({
  id: z.number().int(),
  key: z.string(),
  name: z.string(),
  channel: z.enum(['email', 'sms', 'whatsapp']),
  subject: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  bodyText: z.string(),
  externalTemplateId: z.string().nullable(),
  variables: z.array(z.string()),
  isActive: z.boolean(),
  updatedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function formatActorName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  username: string | null | undefined,
): string | null {
  const full = [firstName, lastName].filter(Boolean).join(' ').trim();
  return full || username || null;
}

export async function adminConfigRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  /* -------------------- Feature Flags (key-value, hard delete) -------------------- */

  typed.get(
    '/feature-flags',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'List all feature flags',
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ flags: z.array(flagItemSchema) }) },
      },
    },
    async () => {
      const rows = await db
        .select({
          flag: featureFlags,
          username: users.username,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
        })
        .from(featureFlags)
        .leftJoin(users, eq(featureFlags.updatedBy, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .orderBy(asc(featureFlags.key));

      return {
        flags: rows.map((r) => ({
          id: r.flag.id,
          key: r.flag.key,
          value: r.flag.value,
          valueType: r.flag.valueType,
          description: r.flag.description,
          updatedByName: formatActorName(r.firstName, r.lastName, r.username),
          createdAt: r.flag.createdAt.toISOString(),
          updatedAt: r.flag.updatedAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/feature-flags',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Create a feature flag',
        security: [{ bearerAuth: [] }],
        body: z.object({
          key: z.string().trim().regex(KEY_RE, 'Use lowercase letters, numbers, ., _, or -'),
          value: z.string(),
          valueType: z.enum(['boolean', 'string', 'number', 'json']).default('boolean'),
          description: z.string().trim().max(400).optional(),
        }),
        response: { 201: z.object({ key: z.string() }) },
      },
    },
    async (request, reply) => {
      const [existing] = await db
        .select({ id: featureFlags.id })
        .from(featureFlags)
        .where(eq(featureFlags.key, request.body.key))
        .limit(1);
      if (existing) {
        throw new AppError(409, 'FLAG_EXISTS', `Feature flag "${request.body.key}" already exists`);
      }

      await db.insert(featureFlags).values({
        key: request.body.key,
        value: request.body.value,
        valueType: request.body.valueType,
        description: request.body.description ?? null,
        updatedBy: request.authUser!.userId,
      });
      invalidateConfigCache();
      return reply.status(201).send({ key: request.body.key });
    },
  );

  typed.patch(
    '/feature-flags/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Update a feature flag by key',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        body: z.object({
          value: z.string().optional(),
          valueType: z.enum(['boolean', 'string', 'number', 'json']).optional(),
          description: z.string().trim().max(400).nullable().optional(),
        }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: featureFlags.id })
        .from(featureFlags)
        .where(eq(featureFlags.key, request.params.key))
        .limit(1);
      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Feature flag not found');
      }

      await db
        .update(featureFlags)
        .set({
          ...(request.body.value !== undefined ? { value: request.body.value } : {}),
          ...(request.body.valueType !== undefined ? { valueType: request.body.valueType } : {}),
          ...(request.body.description !== undefined
            ? { description: request.body.description }
            : {}),
          updatedBy: request.authUser!.userId,
        })
        .where(eq(featureFlags.id, existing.id));

      invalidateConfigCache();
      return { ok: true };
    },
  );

  typed.delete(
    '/feature-flags/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Hard-delete an experimental feature flag',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const deleted = await db
        .delete(featureFlags)
        .where(eq(featureFlags.key, request.params.key))
        .returning({ id: featureFlags.id });
      if (deleted.length === 0) {
        throw new AppError(404, 'NOT_FOUND', 'Feature flag not found');
      }
      invalidateConfigCache();
      return { ok: true };
    },
  );

  /* -------------------- App Preferences (key-value) -------------------- */

  typed.get(
    '/app-preferences',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'List all application preferences',
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ preferences: z.array(prefItemSchema) }) },
      },
    },
    async () => {
      const rows = await db
        .select({
          pref: appPreferences,
          username: users.username,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
        })
        .from(appPreferences)
        .leftJoin(users, eq(appPreferences.updatedBy, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .orderBy(asc(appPreferences.key));

      return {
        preferences: rows.map((r) => ({
          id: r.pref.id,
          key: r.pref.key,
          value: r.pref.value,
          valueType: r.pref.valueType,
          description: r.pref.description,
          updatedByName: formatActorName(r.firstName, r.lastName, r.username),
          createdAt: r.pref.createdAt.toISOString(),
          updatedAt: r.pref.updatedAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/app-preferences',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Create an application preference',
        security: [{ bearerAuth: [] }],
        body: z.object({
          key: z.string().trim().regex(KEY_RE, 'Use lowercase letters, numbers, ., _, or -'),
          value: z.string(),
          valueType: z
            .enum(['string', 'number', 'boolean', 'json', 'template_key'])
            .default('string'),
          description: z.string().trim().max(400).optional(),
        }),
        response: { 201: z.object({ key: z.string() }) },
      },
    },
    async (request, reply) => {
      const [existing] = await db
        .select({ id: appPreferences.id })
        .from(appPreferences)
        .where(eq(appPreferences.key, request.body.key))
        .limit(1);
      if (existing) {
        throw new AppError(409, 'PREF_EXISTS', `Preference "${request.body.key}" already exists`);
      }

      await db.insert(appPreferences).values({
        key: request.body.key,
        value: request.body.value,
        valueType: request.body.valueType,
        description: request.body.description ?? null,
        updatedBy: request.authUser!.userId,
      });
      invalidateConfigCache();
      return reply.status(201).send({ key: request.body.key });
    },
  );

  typed.patch(
    '/app-preferences/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Update an application preference by key',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        body: z.object({
          value: z.string().optional(),
          valueType: z.enum(['string', 'number', 'boolean', 'json', 'template_key']).optional(),
          description: z.string().trim().max(400).nullable().optional(),
        }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: appPreferences.id })
        .from(appPreferences)
        .where(eq(appPreferences.key, request.params.key))
        .limit(1);
      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Application preference not found');
      }

      await db
        .update(appPreferences)
        .set({
          ...(request.body.value !== undefined ? { value: request.body.value } : {}),
          ...(request.body.valueType !== undefined ? { valueType: request.body.valueType } : {}),
          ...(request.body.description !== undefined
            ? { description: request.body.description }
            : {}),
          updatedBy: request.authUser!.userId,
        })
        .where(eq(appPreferences.id, existing.id));

      invalidateConfigCache();
      return { ok: true };
    },
  );

  typed.delete(
    '/app-preferences/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Delete an application preference',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const deleted = await db
        .delete(appPreferences)
        .where(eq(appPreferences.key, request.params.key))
        .returning({ id: appPreferences.id });
      if (deleted.length === 0) {
        throw new AppError(404, 'NOT_FOUND', 'Application preference not found');
      }
      invalidateConfigCache();
      return { ok: true };
    },
  );

  /* -------------------- Multi-Channel Templates (keyed) -------------------- */

  typed.get(
    '/templates',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'List all active communication templates',
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ templates: z.array(templateItemSchema) }) },
      },
    },
    async () => {
      const rows = await db
        .select({
          tpl: templates,
          username: users.username,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
        })
        .from(templates)
        .leftJoin(users, eq(templates.updatedBy, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .where(isNull(templates.deletedAt))
        .orderBy(asc(templates.channel), asc(templates.key));

      return {
        templates: rows.map((r) => ({
          id: r.tpl.id,
          key: r.tpl.key,
          name: r.tpl.name,
          channel: r.tpl.channel,
          subject: r.tpl.subject,
          bodyHtml: r.tpl.bodyHtml,
          bodyText: r.tpl.bodyText,
          externalTemplateId: r.tpl.externalTemplateId,
          variables: r.tpl.variables ?? [],
          isActive: r.tpl.isActive,
          updatedByName: formatActorName(r.firstName, r.lastName, r.username),
          createdAt: r.tpl.createdAt.toISOString(),
          updatedAt: r.tpl.updatedAt.toISOString(),
        })),
      };
    },
  );

  typed.post(
    '/templates',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Create a communication template',
        security: [{ bearerAuth: [] }],
        body: z.object({
          key: z.string().trim().regex(KEY_RE, 'Use lowercase letters, numbers, ., _, or -'),
          name: z.string().trim().min(2).max(120),
          channel: z.enum(['email', 'sms', 'whatsapp']).default('email'),
          subject: z.string().trim().max(200).optional(),
          bodyHtml: z.string().optional(),
          bodyText: z.string().min(1),
          externalTemplateId: z.string().trim().max(120).optional(),
          variables: z.array(z.string().trim()).default([]),
          isActive: z.boolean().default(true),
        }),
        response: { 201: z.object({ key: z.string() }) },
      },
    },
    async (request, reply) => {
      const [existing] = await db
        .select({ id: templates.id })
        .from(templates)
        .where(and(eq(templates.key, request.body.key), isNull(templates.deletedAt)))
        .limit(1);
      if (existing) {
        throw new AppError(409, 'TEMPLATE_EXISTS', `Template "${request.body.key}" already exists`);
      }

      await db.insert(templates).values({
        key: request.body.key,
        name: request.body.name,
        channel: request.body.channel,
        subject: request.body.subject ?? null,
        bodyHtml: request.body.bodyHtml ?? null,
        bodyText: request.body.bodyText,
        externalTemplateId: request.body.externalTemplateId ?? null,
        variables: request.body.variables,
        isActive: request.body.isActive,
        updatedBy: request.authUser!.userId,
      });

      return reply.status(201).send({ key: request.body.key });
    },
  );

  typed.patch(
    '/templates/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Update a communication template by key',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        body: z.object({
          name: z.string().trim().min(2).max(120).optional(),
          channel: z.enum(['email', 'sms', 'whatsapp']).optional(),
          subject: z.string().trim().max(200).nullable().optional(),
          bodyHtml: z.string().nullable().optional(),
          bodyText: z.string().min(1).optional(),
          externalTemplateId: z.string().trim().max(120).nullable().optional(),
          variables: z.array(z.string().trim()).optional(),
          isActive: z.boolean().optional(),
        }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: templates.id })
        .from(templates)
        .where(and(eq(templates.key, request.params.key), isNull(templates.deletedAt)))
        .limit(1);
      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Template not found');
      }

      await db
        .update(templates)
        .set({
          ...(request.body.name !== undefined ? { name: request.body.name } : {}),
          ...(request.body.channel !== undefined ? { channel: request.body.channel } : {}),
          ...(request.body.subject !== undefined ? { subject: request.body.subject } : {}),
          ...(request.body.bodyHtml !== undefined ? { bodyHtml: request.body.bodyHtml } : {}),
          ...(request.body.bodyText !== undefined ? { bodyText: request.body.bodyText } : {}),
          ...(request.body.externalTemplateId !== undefined
            ? { externalTemplateId: request.body.externalTemplateId }
            : {}),
          ...(request.body.variables !== undefined ? { variables: request.body.variables } : {}),
          ...(request.body.isActive !== undefined ? { isActive: request.body.isActive } : {}),
          updatedBy: request.authUser!.userId,
        })
        .where(eq(templates.id, existing.id));

      return { ok: true };
    },
  );

  typed.delete(
    '/templates/:key',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Soft-delete a template by key',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const [existing] = await db
        .select({ id: templates.id })
        .from(templates)
        .where(and(eq(templates.key, request.params.key), isNull(templates.deletedAt)))
        .limit(1);
      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Template not found');
      }

      await db
        .update(templates)
        .set({ deletedAt: new Date(), isActive: false, updatedBy: request.authUser!.userId })
        .where(eq(templates.id, existing.id));

      return { ok: true };
    },
  );

  typed.post(
    '/templates/:key/test-send',
    {
      schema: {
        tags: ['Admin Config'],
        summary: 'Send a test email using a template key',
        security: [{ bearerAuth: [] }],
        params: z.object({ key: z.string().min(1) }),
        body: z.object({
          to: z.string().email(),
          from: z.string().email().optional(),
          variables: z.record(z.string(), z.string()).optional(),
        }),
        response: {
          200: z.object({
            delivered: z.boolean(),
            mode: z.string(),
            templateKey: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const sampleVars: Record<string, string> = {
        student_name: 'Svarakshiya Learner',
        email: request.body.to,
        username: 'learner_demo',
        program_name: '21-Day Challenge: Kurti Mastery + 10 Exclusive Bonuses',
        amount_paid: '₹1,299/-',
        included_items: '21-Day Guided Curriculum, 10 Bonus Resources & Community Access',
        start_date: 'Starts Immediately',
        cta_url: 'https://svarakshiya.com',
        cta_label: 'Open Learning Portal',
        ...(request.body.variables ?? {}),
      };

      return sendTemplatedEmail({
        to: request.body.to,
        templateKey: request.params.key,
        variables: sampleVars,
        from: request.body.from,
      });
    },
  );
}
