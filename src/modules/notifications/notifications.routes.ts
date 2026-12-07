import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { conversationParticipants, conversations, notifications } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';

const notificationSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  linkPath: z.string().nullable(),
  isRead: z.boolean(),
  createdAt: z.string(),
});

export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/',
    {
      schema: {
        tags: ['Notifications'],
        summary: 'List recent notifications for the authenticated user',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            notifications: z.array(notificationSchema),
            unreadCount: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const rows = await db
        .select()
        .from(notifications)
        .where(
          and(eq(notifications.userId, request.authUser.userId), isNull(notifications.deletedAt)),
        )
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(30);

      const unreadCount = rows.filter((r) => !r.isRead).length;

      return {
        notifications: rows.map((r) => ({
          id: r.publicId,
          type: r.type,
          title: r.title,
          body: r.body,
          linkPath: r.linkPath,
          isRead: r.isRead,
          createdAt: r.createdAt.toISOString(),
        })),
        unreadCount,
      };
    },
  );

  typed.post(
    '/:notificationId/read',
    {
      schema: {
        tags: ['Notifications'],
        summary: 'Mark a notification as read',
        security: [{ bearerAuth: [] }],
        params: z.object({ notificationId: z.string().uuid() }),
        response: {
          200: z.object({ success: z.literal(true) }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [updated] = await db
        .update(notifications)
        .set({ isRead: true })
        .where(
          and(
            eq(notifications.publicId, request.params.notificationId),
            eq(notifications.userId, request.authUser.userId),
          ),
        )
        .returning({ type: notifications.type, linkPath: notifications.linkPath });

      if (updated?.type === 'dm' && updated.linkPath) {
        const match = /[?&]thread=([0-9a-f-]+)/i.exec(updated.linkPath);
        if (match?.[1]) {
          const [conv] = await db
            .select({ id: conversations.id })
            .from(conversations)
            .where(eq(conversations.publicId, match[1]))
            .limit(1);
          if (conv) {
            await db
              .update(conversationParticipants)
              .set({ lastReadAt: new Date() })
              .where(
                and(
                  eq(conversationParticipants.conversationId, conv.id),
                  eq(conversationParticipants.userId, request.authUser.userId),
                ),
              );
          }
        }
      }

      return { success: true as const };
    },
  );

  typed.post(
    '/read-all',
    {
      schema: {
        tags: ['Notifications'],
        summary: 'Mark all notifications as read for the current user',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({ success: z.literal(true) }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const updatedRows = await db
        .update(notifications)
        .set({ isRead: true })
        .where(
          and(eq(notifications.userId, request.authUser.userId), eq(notifications.isRead, false)),
        )
        .returning({ type: notifications.type, linkPath: notifications.linkPath });

      const dmThreadPublicIds = Array.from(
        new Set(
          updatedRows
            .filter((r) => r.type === 'dm' && r.linkPath)
            .map((r) => /[?&]thread=([0-9a-f-]+)/i.exec(r.linkPath!)?.[1])
            .filter((id): id is string => Boolean(id)),
        ),
      );
      if (dmThreadPublicIds.length > 0) {
        const convRows = await db
          .select({ id: conversations.id })
          .from(conversations)
          .where(inArray(conversations.publicId, dmThreadPublicIds));
        if (convRows.length > 0) {
          await db
            .update(conversationParticipants)
            .set({ lastReadAt: new Date() })
            .where(
              and(
                inArray(
                  conversationParticipants.conversationId,
                  convRows.map((c) => c.id),
                ),
                eq(conversationParticipants.userId, request.authUser.userId),
              ),
            );
        }
      }

      return { success: true as const };
    },
  );
}
