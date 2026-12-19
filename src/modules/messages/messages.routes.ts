import { and, asc, desc, eq, gt, inArray, isNull, ne, or } from 'drizzle-orm';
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
  permissions,
  rolePermissions,
  roles,
  userProfiles,
  userRoles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import { broadcastToUsers } from '../community/community.ws.js';
import { isFeatureEnabled } from '../config/config.service.js';
import { createAndBroadcastNotifications } from '../notifications/notifications.service.js';

const dmMessageSchema = z.object({
  id: z.string().uuid(),
  from: z.enum(['me', 'them']),
  senderId: z.string().uuid(),
  senderName: z.string(),
  isSupport: z.boolean().optional(),
  text: z.string(),
  time: z.string(),
  createdAt: z.string(),
});

const threadSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  role: z.string(),
  kind: z.enum(['mentor', 'learner', 'support']),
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

async function getSupportResponderIds(): Promise<number[]> {
  const now = new Date();
  const rows = await db
    .selectDistinct({ userId: userRoles.userId })
    .from(userRoles)
    .innerJoin(users, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .innerJoin(rolePermissions, eq(roles.id, rolePermissions.roleId))
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(
      and(
        eq(permissions.key, 'support:respond'),
        eq(users.isActive, true),
        isNull(users.deletedAt),
        isNull(userRoles.deletedAt),
        isNull(roles.deletedAt),
        isNull(rolePermissions.deletedAt),
        isNull(permissions.deletedAt),
        or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
      ),
    );
  return rows.map((r) => r.userId);
}

export async function messagesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', async (request) => {
    if (request.url.includes('/support')) {
      const enabled = await isFeatureEnabled('support_chat_enabled', true);
      if (!enabled) {
        throw new AppError(403, 'FEATURE_DISABLED', 'Support chat is currently disabled');
      }
    } else if (request.url.includes('/contacts')) {
      const enabled = await isFeatureEnabled('dm_enabled', true);
      if (!enabled) {
        throw new AppError(403, 'FEATURE_DISABLED', 'Direct messages are currently disabled');
      }
    }
  });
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

      const { userId, permissions: userPerms } = request.authUser;
      const isSupportResponder = userPerms.includes('support:respond');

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

      const supportConvs = isSupportResponder
        ? await db
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(eq(conversations.kind, 'support'), isNull(conversations.deletedAt)))
        : [];

      const convIdSet = new Set<number>([
        ...myParticipations.map((p) => p.conversationId),
        ...supportConvs.map((c) => c.id),
      ]);

      if (convIdSet.size === 0) {
        return { threads: [] };
      }

      const convIds = Array.from(convIdSet);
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
        const convMsgs = msgsByConv.get(conv.id) ?? [];
        const lastReadAt = lastReadByConv.get(conv.id) ?? null;

        const unread = convMsgs.filter(
          (m) => m.senderId !== userId && (!lastReadAt || m.createdAt > lastReadAt),
        ).length;

        const requester =
          conv.kind === 'support'
            ? (parts.find((p) => p.participant.role === 'member') ?? parts[0])
            : null;

        const mappedMessages = convMsgs.map((m) => {
          const sender = userInfoById.get(m.senderId);
          return {
            id: m.publicId,
            from: m.senderId === userId ? ('me' as const) : ('them' as const),
            senderId: sender?.publicId ?? '',
            senderName: sender?.name ?? 'Member',
            ...(conv.kind === 'support' && requester
              ? { isSupport: m.senderId !== requester.user.id }
              : {}),
            text: m.body,
            time: formatShortTime(m.createdAt),
            createdAt: m.createdAt.toISOString(),
          };
        });

        if (conv.kind === 'support') {
          const isRequester = requester?.user.id === userId || !isSupportResponder;
          const requesterName = requester
            ? formatDisplayName(
                requester.profile?.firstName,
                requester.profile?.lastName,
                requester.user.username,
              )
            : 'Member';
          return {
            id: conv.publicId,
            name: isRequester ? 'Svarakshiya Support' : requesterName,
            role: isRequester
              ? 'Support Team'
              : (requester?.profile?.headline ?? 'Support Request'),
            kind: 'support' as const,
            unread,
            time: formatShortTime(conv.lastMessageAt ?? conv.createdAt),
            recipientId: requester?.user.publicId,
            messages: mappedMessages,
          };
        }

        const other = parts.find((p) => p.user.id !== userId) ?? parts[0];
        const otherName = other
          ? formatDisplayName(
              other.profile?.firstName,
              other.profile?.lastName,
              other.user.username,
            )
          : (conv.title ?? 'Conversation');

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
          messages: mappedMessages,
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
    '/support',
    {
      schema: {
        tags: ['Messages'],
        summary: 'Find or create the authenticated user support conversation',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({ thread: threadSchema }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId } = request.authUser;
      const [existing] = await db
        .select({ conv: conversations })
        .from(conversations)
        .innerJoin(
          conversationParticipants,
          eq(conversations.id, conversationParticipants.conversationId),
        )
        .where(
          and(
            eq(conversations.kind, 'support'),
            eq(conversationParticipants.userId, userId),
            eq(conversationParticipants.role, 'member'),
            isNull(conversations.deletedAt),
            isNull(conversationParticipants.deletedAt),
          ),
        )
        .limit(1);

      let conv = existing?.conv;
      if (!conv) {
        const [created] = await db
          .insert(conversations)
          .values({ kind: 'support', title: 'Svarakshiya Support' })
          .returning();
        if (!created) {
          throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create support conversation');
        }
        conv = created;
        await db.insert(conversationParticipants).values({
          conversationId: conv.id,
          userId,
          role: 'member',
          lastReadAt: new Date(),
        });
      }

      const convMsgs = await db
        .select({
          msg: messages,
          senderPublicId: users.publicId,
          senderUsername: users.username,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
        })
        .from(messages)
        .innerJoin(users, eq(messages.senderId, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .where(and(eq(messages.conversationId, conv.id), isNull(messages.deletedAt)))
        .orderBy(asc(messages.createdAt), asc(messages.id));

      return {
        thread: {
          id: conv.publicId,
          name: 'Svarakshiya Support',
          role: 'Support Team',
          kind: 'support' as const,
          unread: 0,
          time: formatShortTime(conv.lastMessageAt ?? conv.createdAt),
          messages: convMsgs.map((m) => ({
            id: m.msg.publicId,
            from: m.msg.senderId === userId ? ('me' as const) : ('them' as const),
            senderId: m.senderPublicId,
            senderName: formatDisplayName(m.firstName, m.lastName, m.senderUsername),
            isSupport: m.msg.senderId !== userId,
            text: m.msg.body,
            time: formatShortTime(m.msg.createdAt),
            createdAt: m.msg.createdAt.toISOString(),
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
        .select({
          userId: conversationParticipants.userId,
          role: conversationParticipants.role,
        })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conv.id),
            isNull(conversationParticipants.deletedAt),
          ),
        );

      const isParticipant = participants.some((p) => p.userId === userId);
      const isSupportResponder =
        conv.kind === 'support' && request.authUser.permissions.includes('support:respond');

      if (!isParticipant && !isSupportResponder) {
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
        isParticipant
          ? db
              .update(conversationParticipants)
              .set({ lastReadAt: now })
              .where(
                and(
                  eq(conversationParticipants.conversationId, conv.id),
                  eq(conversationParticipants.userId, userId),
                ),
              )
          : db.insert(conversationParticipants).values({
              conversationId: conv.id,
              userId,
              role: 'support',
              lastReadAt: now,
            }),
      ]);

      const [profile] = await db
        .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
        .from(userProfiles)
        .where(eq(userProfiles.userId, userId))
        .limit(1);

      const isRequesterSender =
        conv.kind === 'support' &&
        participants.some((p) => p.userId === userId && p.role === 'member');
      const senderName = formatDisplayName(profile?.firstName, profile?.lastName, username);
      const payload: z.infer<typeof dmMessageSchema> = {
        id: inserted.publicId,
        from: 'me',
        senderId: senderPublicId,
        senderName,
        ...(conv.kind === 'support' ? { isSupport: !isRequesterSender } : {}),
        text: inserted.body,
        time: formatShortTime(inserted.createdAt),
        createdAt: inserted.createdAt.toISOString(),
      };

      const supportIds = conv.kind === 'support' ? await getSupportResponderIds() : [];
      const targetUserIds = Array.from(
        new Set([...participants.map((p) => p.userId), ...supportIds]),
      );

      broadcastToUsers(targetUserIds, {
        type: 'dm:created',
        threadId: conv.publicId,
        senderUserId: senderPublicId,
        message: payload,
      });

      const recipients = targetUserIds.filter((id) => id !== userId);
      const linkView = conv.kind === 'support' ? 'support' : 'messages';
      const notifTitle =
        conv.kind === 'support'
          ? isRequesterSender
            ? `New support message from ${senderName}`
            : 'Svarakshiya Support replied'
          : `New message from ${senderName}`;

      await createAndBroadcastNotifications(
        recipients.map((recipientId) => ({
          userId: recipientId,
          type: 'dm',
          title: notifTitle,
          body: request.body.body.slice(0, 120),
          linkPath: `/community?view=${linkView}&thread=${conv.publicId}`,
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
        .select({ id: conversations.id, kind: conversations.kind })
        .from(conversations)
        .where(
          and(eq(conversations.publicId, request.params.threadId), isNull(conversations.deletedAt)),
        )
        .limit(1);

      if (!conv) {
        throw new AppError(404, 'NOT_FOUND', 'Conversation not found');
      }

      const [existingParticipant] = await db
        .select({ id: conversationParticipants.id })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conv.id),
            eq(conversationParticipants.userId, request.authUser.userId),
            isNull(conversationParticipants.deletedAt),
          ),
        )
        .limit(1);

      const readUpdate = existingParticipant
        ? db
            .update(conversationParticipants)
            .set({ lastReadAt: new Date() })
            .where(eq(conversationParticipants.id, existingParticipant.id))
        : conv.kind === 'support' && request.authUser.permissions.includes('support:respond')
          ? db.insert(conversationParticipants).values({
              conversationId: conv.id,
              userId: request.authUser.userId,
              role: 'support',
              lastReadAt: new Date(),
            })
          : Promise.resolve();

      const linkView = conv.kind === 'support' ? 'support' : 'messages';
      await Promise.all([
        readUpdate,
        db
          .update(notifications)
          .set({ isRead: true })
          .where(
            and(
              eq(notifications.userId, request.authUser.userId),
              eq(notifications.type, 'dm'),
              eq(
                notifications.linkPath,
                `/community?view=${linkView}&thread=${request.params.threadId}`,
              ),
              eq(notifications.isRead, false),
            ),
          ),
      ]);

      return { success: true as const };
    },
  );
}
