import { and, asc, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import {
  conversationParticipants,
  conversations,
  courses,
  messages,
  notifications,
  roles,
  userProfiles,
  userRoles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import { broadcastToUsers } from '../community/community.ws.js';
import { createAndBroadcastNotifications } from '../notifications/notifications.service.js';

const dmMessageSchema = z.object({
  id: z.string().uuid(),
  from: z.enum(['me', 'them']),
  senderId: z.string().uuid(),
  senderName: z.string(),
  text: z.string(),
  time: z.string(),
  createdAt: z.string(),
});

const threadSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  role: z.string(),
  kind: z.enum(['mentor', 'learner']),
  masterclass: z.string().optional(),
  unread: z.number().int(),
  time: z.string(),
  recipientId: z.string().uuid().optional(),
  messages: z.array(dmMessageSchema),
});

const contactSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  name: z.string(),
  headline: z.string(),
  kind: z.enum(['mentor', 'learner']),
});

function formatDisplayName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  username: string,
): string {
  const full = [firstName, lastName].filter(Boolean).join(' ').trim();
  return full || username;
}

function formatShortTime(d: Date | null | undefined): string {
  if (!d) return 'New';
  return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}

export async function messagesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/threads',
    {
      schema: {
        tags: ['Messages'],
        summary: 'List direct/group message conversations for the authenticated user',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            threads: z.array(threadSchema),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId } = request.authUser;

      const myParticipations = await db
        .select({
          conversationId: conversationParticipants.conversationId,
          lastReadAt: conversationParticipants.lastReadAt,
        })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.deletedAt),
          ),
        );

      if (myParticipations.length === 0) {
        return { threads: [] };
      }

      const convIds = myParticipations.map((p) => p.conversationId);
      const lastReadByConv = new Map(myParticipations.map((p) => [p.conversationId, p.lastReadAt]));

      const [convRows, participantRows, messageRows] = await Promise.all([
        db
          .select({
            conv: conversations,
            courseTitle: courses.title,
          })
          .from(conversations)
          .leftJoin(courses, eq(conversations.courseId, courses.id))
          .where(and(inArray(conversations.id, convIds), isNull(conversations.deletedAt)))
          .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt)),
        db
          .select({
            participant: conversationParticipants,
            user: {
              id: users.id,
              publicId: users.publicId,
              username: users.username,
            },
            profile: {
              firstName: userProfiles.firstName,
              lastName: userProfiles.lastName,
              headline: userProfiles.headline,
            },
          })
          .from(conversationParticipants)
          .innerJoin(users, eq(conversationParticipants.userId, users.id))
          .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
          .where(
            and(
              inArray(conversationParticipants.conversationId, convIds),
              isNull(conversationParticipants.deletedAt),
            ),
          ),
        db
          .select()
          .from(messages)
          .where(and(inArray(messages.conversationId, convIds), isNull(messages.deletedAt)))
          .orderBy(asc(messages.createdAt), asc(messages.id)),
      ]);

      const participantsByConv = new Map<number, typeof participantRows>();
      const userInfoById = new Map<
        number,
        { publicId: string; name: string; headline: string | null }
      >();

      for (const row of participantRows) {
        const list = participantsByConv.get(row.participant.conversationId) ?? [];
        list.push(row);
        participantsByConv.set(row.participant.conversationId, list);
        userInfoById.set(row.user.id, {
          publicId: row.user.publicId,
          name: formatDisplayName(row.profile?.firstName, row.profile?.lastName, row.user.username),
          headline: row.profile?.headline ?? null,
        });
      }

      const msgsByConv = new Map<number, typeof messageRows>();
      for (const m of messageRows) {
        const list = msgsByConv.get(m.conversationId) ?? [];
        list.push(m);
        msgsByConv.set(m.conversationId, list);
      }

      const threads: z.infer<typeof threadSchema>[] = convRows.map(({ conv, courseTitle }) => {
        const parts = participantsByConv.get(conv.id) ?? [];
        const other = parts.find((p) => p.user.id !== userId) ?? parts[0];
        const otherName = other
          ? formatDisplayName(
              other.profile?.firstName,
              other.profile?.lastName,
              other.user.username,
            )
          : (conv.title ?? 'Conversation');
        const convMsgs = msgsByConv.get(conv.id) ?? [];
        const lastReadAt = lastReadByConv.get(conv.id) ?? null;

        const unread = convMsgs.filter(
          (m) => m.senderId !== userId && (!lastReadAt || m.createdAt > lastReadAt),
        ).length;

        const isMentor = parts.some((p) => p.user.id !== userId && p.participant.role === 'mentor');

        return {
          id: conv.publicId,
          name: conv.kind === 'group' && conv.title ? conv.title : otherName,
          role: other?.profile?.headline ?? (isMentor ? 'Mentor' : 'Academy Member'),
          kind: isMentor ? 'mentor' : 'learner',
          ...(courseTitle ? { masterclass: courseTitle } : {}),
          unread,
          time: formatShortTime(conv.lastMessageAt ?? conv.createdAt),
          recipientId: other?.user.publicId,
          messages: convMsgs.map((m) => {
            const sender = userInfoById.get(m.senderId);
            return {
              id: m.publicId,
              from: m.senderId === userId ? ('me' as const) : ('them' as const),
              senderId: sender?.publicId ?? '',
              senderName: sender?.name ?? 'Member',
              text: m.body,
              time: formatShortTime(m.createdAt),
              createdAt: m.createdAt.toISOString(),
            };
          }),
        };
      });

      return { threads };
    },
  );

  typed.get(
    '/contacts',
    {
      schema: {
        tags: ['Messages'],
        summary: 'List academy members & mentors available to message',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            contacts: z.array(contactSchema),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId } = request.authUser;
      const rows = await db
        .select({
          user: {
            id: users.id,
            publicId: users.publicId,
            username: users.username,
          },
          profile: {
            firstName: userProfiles.firstName,
            lastName: userProfiles.lastName,
            headline: userProfiles.headline,
          },
          roleRank: roles.rank,
        })
        .from(users)
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .leftJoin(userRoles, and(eq(users.id, userRoles.userId), isNull(userRoles.deletedAt)))
        .leftJoin(roles, and(eq(userRoles.roleId, roles.id), isNull(roles.deletedAt)))
        .where(and(ne(users.id, userId), eq(users.isActive, true), isNull(users.deletedAt)))
        .orderBy(asc(users.id));

      const byUser = new Map<
        number,
        {
          id: string;
          username: string;
          name: string;
          headline: string;
          maxRank: number;
        }
      >();

      for (const r of rows) {
        const existing = byUser.get(r.user.id);
        const rank = r.roleRank ?? 0;
        if (existing) {
          existing.maxRank = Math.max(existing.maxRank, rank);
        } else {
          byUser.set(r.user.id, {
            id: r.user.publicId,
            username: r.user.username,
            name: formatDisplayName(r.profile?.firstName, r.profile?.lastName, r.user.username),
            headline: r.profile?.headline ?? (rank >= 80 ? 'Mentor' : 'Academy Member'),
            maxRank: rank,
          });
        }
      }

      const contacts = Array.from(byUser.values())
        .sort((a, b) => b.maxRank - a.maxRank || a.name.localeCompare(b.name))
        .map((c) => ({
          id: c.id,
          username: c.username,
          name: c.name,
          headline: c.headline,
          kind: c.maxRank >= 80 ? ('mentor' as const) : ('learner' as const),
        }));

      return { contacts };
    },
  );

  typed.post(
    '/threads',
    {
      schema: {
        tags: ['Messages'],
        summary: 'Find or create a 1:1 direct conversation with another user',
        security: [{ bearerAuth: [] }],
        body: z.object({
          recipientId: z.string().uuid(),
        }),
        response: {
          200: z.object({ thread: threadSchema }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId, maxRank } = request.authUser;
      const [recipient] = await db
        .select({
          user: { id: users.id, publicId: users.publicId, username: users.username },
          profile: {
            firstName: userProfiles.firstName,
            lastName: userProfiles.lastName,
            headline: userProfiles.headline,
          },
        })
        .from(users)
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .where(
          and(
            eq(users.publicId, request.body.recipientId),
            eq(users.isActive, true),
            isNull(users.deletedAt),
          ),
        )
        .limit(1);

      if (!recipient) {
        throw new AppError(404, 'NOT_FOUND', 'Recipient user not found');
      }
      if (recipient.user.id === userId) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Cannot start a conversation with yourself');
      }

      // Check if a 1:1 'direct' conversation already exists between these two users
      const myConvs = await db
        .select({ conversationId: conversationParticipants.conversationId })
        .from(conversationParticipants)
        .innerJoin(conversations, eq(conversationParticipants.conversationId, conversations.id))
        .where(
          and(
            eq(conversationParticipants.userId, userId),
            eq(conversations.kind, 'direct'),
            isNull(conversationParticipants.deletedAt),
            isNull(conversations.deletedAt),
          ),
        );

      let existingConvId: number | null = null;
      if (myConvs.length > 0) {
        const [shared] = await db
          .select({ conversationId: conversationParticipants.conversationId })
          .from(conversationParticipants)
          .where(
            and(
              inArray(
                conversationParticipants.conversationId,
                myConvs.map((c) => c.conversationId),
              ),
              eq(conversationParticipants.userId, recipient.user.id),
              isNull(conversationParticipants.deletedAt),
            ),
          )
          .limit(1);
        if (shared) existingConvId = shared.conversationId;
      }

      const recipientRoles = await db
        .select({ rank: roles.rank })
        .from(userRoles)
        .innerJoin(roles, eq(userRoles.roleId, roles.id))
        .where(and(eq(userRoles.userId, recipient.user.id), isNull(userRoles.deletedAt)));
      const recipientMaxRank = Math.max(0, ...recipientRoles.map((r) => r.rank));

      if (!existingConvId) {
        const [createdConv] = await db.insert(conversations).values({ kind: 'direct' }).returning();
        if (!createdConv) {
          throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create conversation');
        }
        existingConvId = createdConv.id;

        await db.insert(conversationParticipants).values([
          {
            conversationId: createdConv.id,
            userId,
            role: maxRank >= 80 ? 'mentor' : 'member',
            lastReadAt: new Date(),
          },
          {
            conversationId: createdConv.id,
            userId: recipient.user.id,
            role: recipientMaxRank >= 80 ? 'mentor' : 'member',
          },
        ]);
      }

      const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, existingConvId))
        .limit(1);

      const convMsgs = await db
        .select()
        .from(messages)
        .where(and(eq(messages.conversationId, existingConvId), isNull(messages.deletedAt)))
        .orderBy(asc(messages.createdAt), asc(messages.id));

      const recipientName = formatDisplayName(
        recipient.profile?.firstName,
        recipient.profile?.lastName,
        recipient.user.username,
      );

      return {
        thread: {
          id: conv!.publicId,
          name: recipientName,
          role:
            recipient.profile?.headline ?? (recipientMaxRank >= 80 ? 'Mentor' : 'Academy Member'),
          kind: recipientMaxRank >= 80 ? ('mentor' as const) : ('learner' as const),
          unread: 0,
          time: formatShortTime(conv?.lastMessageAt ?? conv?.createdAt),
          recipientId: recipient.user.publicId,
          messages: convMsgs.map((m) => ({
            id: m.publicId,
            from: m.senderId === userId ? ('me' as const) : ('them' as const),
            senderId: m.senderId === userId ? request.authUser!.publicId : recipient.user.publicId,
            senderName: m.senderId === userId ? request.authUser!.username : recipientName,
            text: m.body,
            time: formatShortTime(m.createdAt),
            createdAt: m.createdAt.toISOString(),
          })),
        },
      };
    },
  );

  typed.post(
    '/threads/:threadId/messages',
    {
      schema: {
        tags: ['Messages'],
        summary: 'Send a message in a conversation and broadcast live via WebSocket',
        security: [{ bearerAuth: [] }],
        params: z.object({ threadId: z.string().uuid() }),
        body: z.object({ body: z.string().trim().min(1).max(4000) }),
        response: {
          201: z.object({ message: dmMessageSchema }),
        },
      },
    },
    async (request, reply) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId, publicId: senderPublicId, username } = request.authUser;
      const [conv] = await db
        .select()
        .from(conversations)
        .where(
          and(eq(conversations.publicId, request.params.threadId), isNull(conversations.deletedAt)),
        )
        .limit(1);

      if (!conv) {
        throw new AppError(404, 'NOT_FOUND', 'Conversation not found');
      }

      const participants = await db
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conv.id),
            isNull(conversationParticipants.deletedAt),
          ),
        );

      if (!participants.some((p) => p.userId === userId)) {
        throw new AppError(403, 'FORBIDDEN', 'You are not a participant in this conversation');
      }

      const [inserted] = await db
        .insert(messages)
        .values({
          conversationId: conv.id,
          senderId: userId,
          body: request.body.body,
        })
        .returning();

      if (!inserted) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to send message');
      }

      const now = inserted.createdAt;
      await Promise.all([
        db
          .update(conversations)
          .set({
            lastMessageAt: now,
            lastMessagePreview: request.body.body.slice(0, 120),
          })
          .where(eq(conversations.id, conv.id)),
        db
          .update(conversationParticipants)
          .set({ lastReadAt: now })
          .where(
            and(
              eq(conversationParticipants.conversationId, conv.id),
              eq(conversationParticipants.userId, userId),
            ),
          ),
      ]);

      const [profile] = await db
        .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
        .from(userProfiles)
        .where(eq(userProfiles.userId, userId))
        .limit(1);

      const senderName = formatDisplayName(profile?.firstName, profile?.lastName, username);
      const payload: z.infer<typeof dmMessageSchema> = {
        id: inserted.publicId,
        from: 'me',
        senderId: senderPublicId,
        senderName,
        text: inserted.body,
        time: formatShortTime(inserted.createdAt),
        createdAt: inserted.createdAt.toISOString(),
      };

      broadcastToUsers(
        participants.map((p) => p.userId),
        {
          type: 'dm:created',
          threadId: conv.publicId,
          senderUserId: senderPublicId,
          message: payload,
        },
      );

      const recipients = participants.filter((p) => p.userId !== userId);
      await createAndBroadcastNotifications(
        recipients.map((r) => ({
          userId: r.userId,
          type: 'dm',
          title: `New message from ${senderName}`,
          body: request.body.body.slice(0, 120),
          linkPath: `/community?view=messages&thread=${conv.publicId}`,
        })),
      );

      return reply.code(201).send({ message: payload });
    },
  );

  typed.post(
    '/threads/:threadId/read',
    {
      schema: {
        tags: ['Messages'],
        summary: 'Mark all messages in a conversation as read for the current user',
        security: [{ bearerAuth: [] }],
        params: z.object({ threadId: z.string().uuid() }),
        response: {
          200: z.object({ success: z.literal(true) }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [conv] = await db
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(eq(conversations.publicId, request.params.threadId), isNull(conversations.deletedAt)),
        )
        .limit(1);

      if (!conv) {
        throw new AppError(404, 'NOT_FOUND', 'Conversation not found');
      }

      await Promise.all([
        db
          .update(conversationParticipants)
          .set({ lastReadAt: new Date() })
          .where(
            and(
              eq(conversationParticipants.conversationId, conv.id),
              eq(conversationParticipants.userId, request.authUser.userId),
            ),
          ),
        db
          .update(notifications)
          .set({ isRead: true })
          .where(
            and(
              eq(notifications.userId, request.authUser.userId),
              eq(notifications.type, 'dm'),
              eq(
                notifications.linkPath,
                `/community?view=messages&thread=${request.params.threadId}`,
              ),
              eq(notifications.isRead, false),
            ),
          ),
      ]);

      return { success: true as const };
    },
  );
}
