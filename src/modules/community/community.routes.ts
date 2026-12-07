import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import {
  attachments,
  channelPosts,
  channels,
  comments,
  likes,
  policies,
  posts,
  sections,
  userProfiles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../lib/rbac.js';
import {
  assertPostMatchesChannelPolicy,
  canUserPostInChannel,
  channelPolicyConfigSchema,
  effectiveReactionsSchema,
  normalizeChannelPolicy,
  normalizePostPolicy,
  postPolicyConfigSchema,
  resolveEffectiveReactions,
} from './community.policy.js';
import {
  broadcastCommunityEvent,
  registerCommunityWebsocket,
  type ChannelAccessGate,
} from './community.ws.js';
import { createAndBroadcastNotifications } from '../notifications/notifications.service.js';

const channelSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  minRoleRank: z.number().int(),
  minWriteRoleRank: z.number().int(),
  canPost: z.boolean(),
  policyId: z.string().uuid().nullable(),
  postingPolicy: channelPolicyConfigSchema.shape.posting,
  reactionPolicy: channelPolicyConfigSchema.shape.reactions,
});

const sectionSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  tag: z.string().nullable(),
  hasNew: z.boolean(),
  minRoleRank: z.number().int(),
  channels: z.array(channelSchema),
});

const attachmentSummarySchema = z.object({
  id: z.string().uuid(),
  fileName: z.string(),
  mimeType: z.string(),
  title: z.string().nullable(),
});

const authorSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  name: z.string(),
  headline: z.string().nullable(),
});

const commentSchema = z.object({
  id: z.string().uuid(),
  postId: z.string().uuid(),
  parentCommentId: z.string().uuid().nullable(),
  commentType: z.string(),
  body: z.string(),
  likesCount: z.number().int().nullable(),
  likedByMe: z.boolean(),
  createdAt: z.string(),
  author: authorSchema,
});

const postSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  channelName: z.string(),
  channelIds: z.array(z.string().uuid()),
  channelNames: z.array(z.string()),
  postType: z.string(),
  title: z.string(),
  body: z.string(),
  topicTag: z.string().nullable(),
  isPinned: z.boolean(),
  likesCount: z.number().int().nullable(),
  commentsCount: z.number().int().nullable(),
  likedByMe: z.boolean(),
  policyId: z.string().uuid().nullable(),
  effectiveReactions: effectiveReactionsSchema,
  attachments: z.array(attachmentSummarySchema),
  comments: z.array(commentSchema),
  createdAt: z.string(),
  author: authorSchema,
});

function formatAuthorName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  username: string,
): string {
  const full = [firstName, lastName].filter(Boolean).join(' ').trim();
  return full || username;
}

interface AccessibleChannelRow {
  id: number;
  publicId: string;
  name: string;
  sectionMinRank: number;
  minRoleRank: number;
  minWriteRoleRank: number;
  policyConfig: ReturnType<typeof normalizeChannelPolicy>;
}

/**
 * Loads all channels accessible to `maxRank`, optionally filtered to specific channel UUIDs.
 */
async function loadAccessibleChannels(
  maxRank: number,
  channelPublicIds?: string[],
): Promise<AccessibleChannelRow[]> {
  const rows = await db
    .select({
      channel: channels,
      sectionMinRank: sections.minRoleRank,
      policyConfig: policies.config,
    })
    .from(channels)
    .innerJoin(sections, eq(channels.sectionId, sections.id))
    .leftJoin(policies, and(eq(channels.policyId, policies.id), isNull(policies.deletedAt)))
    .where(
      and(
        lte(sections.minRoleRank, maxRank),
        lte(channels.minRoleRank, maxRank),
        isNull(sections.deletedAt),
        isNull(channels.deletedAt),
        ...(channelPublicIds && channelPublicIds.length > 0
          ? [inArray(channels.publicId, channelPublicIds)]
          : []),
      ),
    )
    .orderBy(asc(channels.position), asc(channels.id));

  return rows.map((r) => ({
    id: r.channel.id,
    publicId: r.channel.publicId,
    name: r.channel.name,
    sectionMinRank: r.sectionMinRank,
    minRoleRank: r.channel.minRoleRank,
    minWriteRoleRank: r.channel.minWriteRoleRank,
    policyConfig: normalizeChannelPolicy(r.policyConfig),
  }));
}

/**
 * Resolves a post's accessible channel gates and effective reaction policy for a given user rank.
 */
async function loadPostAccessContext(postPublicId: string, maxRank: number) {
  const [postRow] = await db
    .select({
      post: posts,
      postPolicyConfig: policies.config,
    })
    .from(posts)
    .leftJoin(policies, and(eq(posts.policyId, policies.id), isNull(policies.deletedAt)))
    .where(and(eq(posts.publicId, postPublicId), isNull(posts.deletedAt)))
    .limit(1);

  if (!postRow) {
    throw new AppError(404, 'NOT_FOUND', 'Post not found');
  }

  const linkedChannels = await db
    .select({
      channel: channels,
      sectionMinRank: sections.minRoleRank,
      policyConfig: policies.config,
    })
    .from(channelPosts)
    .innerJoin(channels, eq(channelPosts.channelId, channels.id))
    .innerJoin(sections, eq(channels.sectionId, sections.id))
    .leftJoin(policies, and(eq(channels.policyId, policies.id), isNull(policies.deletedAt)))
    .where(
      and(
        eq(channelPosts.postId, postRow.post.id),
        isNull(channelPosts.deletedAt),
        isNull(channels.deletedAt),
        isNull(sections.deletedAt),
      ),
    );

  const allGates: ChannelAccessGate[] = linkedChannels.map((c) => ({
    channelId: c.channel.publicId,
    requiredRank: Math.max(c.sectionMinRank, c.channel.minRoleRank),
  }));

  const userChannels = linkedChannels.filter(
    (c) => Math.max(c.sectionMinRank, c.channel.minRoleRank) <= maxRank,
  );
  if (userChannels.length === 0) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this post');
  }

  const primary =
    userChannels.find((c) => c.channel.id === postRow.post.channelId) ?? userChannels[0]!;
  const channelPolicy = normalizeChannelPolicy(primary.policyConfig);
  const postOverride = normalizePostPolicy(postRow.postPolicyConfig);
  const effectiveReactions = resolveEffectiveReactions(channelPolicy, postOverride);

  return {
    post: postRow.post,
    primaryChannelPublicId: primary.channel.publicId,
    channelPolicy,
    effectiveReactions,
    allGates,
  };
}

/**
 * Toggles a like on a post or comment in a single shared helper.
 */
async function toggleTargetLike(
  userId: number,
  userPublicId: string,
  targetType: 'post' | 'comment',
  targetId: number,
  targetPublicId: string,
  gates: ChannelAccessGate[],
): Promise<{ liked: boolean; likesCount: number }> {
  const [existing] = await db
    .select({ id: likes.id })
    .from(likes)
    .where(
      and(
        eq(likes.userId, userId),
        eq(likes.targetType, targetType),
        eq(likes.targetId, targetId),
        isNull(likes.deletedAt),
      ),
    )
    .limit(1);

  const liked = !existing;
  const delta = liked ? 1 : -1;

  if (existing) {
    await db.update(likes).set({ deletedAt: new Date() }).where(eq(likes.id, existing.id));
  } else {
    await db.insert(likes).values({
      userId,
      targetType,
      targetId,
    });
  }

  let likesCount = 0;
  if (targetType === 'post') {
    const [updated] = await db
      .update(posts)
      .set({ likesCount: sql`GREATEST(0, ${posts.likesCount} + ${delta})` })
      .where(eq(posts.id, targetId))
      .returning({ likesCount: posts.likesCount });
    likesCount = updated?.likesCount ?? 0;
  } else {
    const [updated] = await db
      .update(comments)
      .set({ likesCount: sql`GREATEST(0, ${comments.likesCount} + ${delta})` })
      .where(eq(comments.id, targetId))
      .returning({ likesCount: comments.likesCount });
    likesCount = updated?.likesCount ?? 0;
  }

  broadcastCommunityEvent(gates, {
    type: 'like:toggled',
    targetType,
    targetId: targetPublicId,
    likesCount,
    actorUserId: userPublicId,
    liked,
  });

  return { liked, likesCount };
}

export async function communityRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.startsWith('/api/v1/community/ws')) return;
    await requireAuth(request, reply);
  });
  const typed = app.withTypeProvider<ZodTypeProvider>();

  await registerCommunityWebsocket(app);

  typed.get(
    '/sections',
    {
      schema: {
        tags: ['Community'],
        summary: 'List community sections & channels accessible to the current user rank',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            sections: z.array(sectionSchema),
            maxRank: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { maxRank } = request.authUser;
      const sectionRows = await db
        .select()
        .from(sections)
        .where(and(lte(sections.minRoleRank, maxRank), isNull(sections.deletedAt)))
        .orderBy(asc(sections.position), asc(sections.id));

      if (sectionRows.length === 0) {
        return { sections: [], maxRank };
      }

      const sectionIds = sectionRows.map((s) => s.id);
      const channelRows = await db
        .select({
          channel: channels,
          policyPublicId: policies.publicId,
          policyConfig: policies.config,
        })
        .from(channels)
        .leftJoin(policies, and(eq(channels.policyId, policies.id), isNull(policies.deletedAt)))
        .where(
          and(
            inArray(channels.sectionId, sectionIds),
            lte(channels.minRoleRank, maxRank),
            isNull(channels.deletedAt),
          ),
        )
        .orderBy(asc(channels.position), asc(channels.id));

      const channelsBySection = new Map<number, z.infer<typeof channelSchema>[]>();
      for (const { channel: ch, policyPublicId, policyConfig } of channelRows) {
        const normalized = normalizeChannelPolicy(policyConfig);
        const list = channelsBySection.get(ch.sectionId) ?? [];
        list.push({
          id: ch.publicId,
          slug: ch.slug,
          name: ch.name,
          description: ch.description,
          minRoleRank: ch.minRoleRank,
          minWriteRoleRank: ch.minWriteRoleRank,
          canPost: canUserPostInChannel(maxRank, ch.minWriteRoleRank, normalized),
          policyId: policyPublicId ?? null,
          postingPolicy: normalized.posting,
          reactionPolicy: normalized.reactions,
        });
        channelsBySection.set(ch.sectionId, list);
      }

      return {
        sections: sectionRows.map((s) => ({
          id: s.publicId,
          slug: s.slug,
          title: s.name,
          tag: s.tag,
          hasNew: s.hasNew,
          minRoleRank: s.minRoleRank,
          channels: channelsBySection.get(s.id) ?? [],
        })),
        maxRank,
      };
    },
  );

  typed.get(
    '/policies',
    {
      schema: {
        tags: ['Community'],
        summary: 'List reusable channel or post policies',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          type: z.enum(['channel', 'post']).optional(),
        }),
        response: {
          200: z.object({
            policies: z.array(
              z.object({
                id: z.string().uuid(),
                slug: z.string(),
                name: z.string(),
                description: z.string(),
                policyType: z.string(),
                config: z.union([channelPolicyConfigSchema, postPolicyConfigSchema]),
              }),
            ),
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
        .from(policies)
        .where(
          and(
            isNull(policies.deletedAt),
            ...(request.query.type ? [eq(policies.policyType, request.query.type)] : []),
          ),
        )
        .orderBy(asc(policies.id));

      return {
        policies: rows.map((p) => ({
          id: p.publicId,
          slug: p.slug,
          name: p.name,
          description: p.description,
          policyType: p.policyType,
          config:
            p.policyType === 'post'
              ? (normalizePostPolicy(p.config) ?? {})
              : normalizeChannelPolicy(p.config),
        })),
      };
    },
  );

  typed.get(
    '/posts',
    {
      schema: {
        tags: ['Community'],
        summary: 'List community posts in channels accessible to the current user rank',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          channelId: z.string().uuid().optional(),
        }),
        response: {
          200: z.object({
            posts: z.array(postSchema),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { maxRank, userId } = request.authUser;
      const accessibleChannels = await loadAccessibleChannels(
        maxRank,
        request.query.channelId ? [request.query.channelId] : undefined,
      );

      if (accessibleChannels.length === 0) {
        return { posts: [] };
      }

      const channelById = new Map(accessibleChannels.map((c) => [c.id, c]));
      const channelIds = accessibleChannels.map((c) => c.id);

      const postRows = await db
        .select({
          linkChannelId: channelPosts.channelId,
          linkPinned: channelPosts.isPinned,
          post: posts,
          postPolicyPublicId: policies.publicId,
          postPolicyConfig: policies.config,
          author: {
            id: users.publicId,
            username: users.username,
            firstName: userProfiles.firstName,
            lastName: userProfiles.lastName,
            headline: userProfiles.headline,
          },
        })
        .from(channelPosts)
        .innerJoin(posts, eq(channelPosts.postId, posts.id))
        .innerJoin(users, eq(posts.authorId, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .leftJoin(policies, and(eq(posts.policyId, policies.id), isNull(policies.deletedAt)))
        .where(
          and(
            inArray(channelPosts.channelId, channelIds),
            isNull(channelPosts.deletedAt),
            isNull(posts.deletedAt),
          ),
        )
        .orderBy(desc(channelPosts.isPinned), desc(posts.createdAt), desc(posts.id))
        .limit(100);

      if (postRows.length === 0) {
        return { posts: [] };
      }

      // Deduplicate cross-posted rows while preserving channel list & order
      const dedupedPosts = new Map<
        number,
        {
          post: (typeof postRows)[number]['post'];
          author: (typeof postRows)[number]['author'];
          postPolicyPublicId: string | null;
          postPolicyConfig: (typeof postRows)[number]['postPolicyConfig'];
          isPinned: boolean;
          channels: AccessibleChannelRow[];
        }
      >();

      for (const row of postRows) {
        const ch = channelById.get(row.linkChannelId);
        if (!ch) continue;
        const existing = dedupedPosts.get(row.post.id);
        if (existing) {
          if (!existing.channels.some((c) => c.id === ch.id)) {
            existing.channels.push(ch);
          }
          existing.isPinned = existing.isPinned || row.linkPinned;
        } else {
          dedupedPosts.set(row.post.id, {
            post: row.post,
            author: row.author,
            postPolicyPublicId: row.postPolicyPublicId,
            postPolicyConfig: row.postPolicyConfig,
            isPinned: row.linkPinned || row.post.isPinned,
            channels: [ch],
          });
        }
      }

      const postDbIds = Array.from(dedupedPosts.keys());

      const [attachmentRows, postLikeRows, topCommentRows] = await Promise.all([
        db
          .select()
          .from(attachments)
          .where(
            and(
              eq(attachments.targetType, 'post'),
              inArray(attachments.targetId, postDbIds),
              isNull(attachments.deletedAt),
            ),
          )
          .orderBy(asc(attachments.position), asc(attachments.id)),
        db
          .select({ targetId: likes.targetId })
          .from(likes)
          .where(
            and(
              eq(likes.userId, userId),
              eq(likes.targetType, 'post'),
              inArray(likes.targetId, postDbIds),
              isNull(likes.deletedAt),
            ),
          ),
        db
          .select({
            comment: comments,
            author: {
              id: users.publicId,
              username: users.username,
              firstName: userProfiles.firstName,
              lastName: userProfiles.lastName,
              headline: userProfiles.headline,
            },
          })
          .from(comments)
          .innerJoin(users, eq(comments.authorId, users.id))
          .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
          .where(
            and(
              eq(comments.targetType, 'post'),
              inArray(comments.targetId, postDbIds),
              isNull(comments.deletedAt),
            ),
          )
          .orderBy(asc(comments.createdAt), asc(comments.id)),
      ]);

      // Load one level of replies (targetType = 'comment') for those top-level comments
      const topCommentIds = topCommentRows.map((c) => c.comment.id);
      const replyRows =
        topCommentIds.length > 0
          ? await db
              .select({
                comment: comments,
                author: {
                  id: users.publicId,
                  username: users.username,
                  firstName: userProfiles.firstName,
                  lastName: userProfiles.lastName,
                  headline: userProfiles.headline,
                },
              })
              .from(comments)
              .innerJoin(users, eq(comments.authorId, users.id))
              .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
              .where(
                and(
                  eq(comments.targetType, 'comment'),
                  inArray(comments.targetId, topCommentIds),
                  isNull(comments.deletedAt),
                ),
              )
              .orderBy(asc(comments.createdAt), asc(comments.id))
          : [];

      const allCommentIds = [...topCommentIds, ...replyRows.map((r) => r.comment.id)];
      const commentLikeRows =
        allCommentIds.length > 0
          ? await db
              .select({ targetId: likes.targetId })
              .from(likes)
              .where(
                and(
                  eq(likes.userId, userId),
                  eq(likes.targetType, 'comment'),
                  inArray(likes.targetId, allCommentIds),
                  isNull(likes.deletedAt),
                ),
              )
          : [];

      const likedPostSet = new Set(postLikeRows.map((l) => l.targetId));
      const likedCommentSet = new Set(commentLikeRows.map((l) => l.targetId));
      const attachmentsByPost = new Map<number, z.infer<typeof attachmentSummarySchema>[]>();
      for (const att of attachmentRows) {
        if (!att.targetId) continue;
        const list = attachmentsByPost.get(att.targetId) ?? [];
        list.push({
          id: att.publicId,
          fileName: att.fileName,
          mimeType: att.mimeType,
          title: att.title,
        });
        attachmentsByPost.set(att.targetId, list);
      }

      const postPublicIdById = new Map(
        Array.from(dedupedPosts.entries()).map(([id, item]) => [id, item.post.publicId]),
      );
      const topCommentById = new Map(topCommentRows.map((r) => [r.comment.id, r.comment]));

      const commentsByPost = new Map<number, z.infer<typeof commentSchema>[]>();
      for (const r of topCommentRows) {
        const postId = r.comment.targetId;
        const list = commentsByPost.get(postId) ?? [];
        list.push({
          id: r.comment.publicId,
          postId: postPublicIdById.get(postId) ?? '',
          parentCommentId: null,
          commentType: r.comment.commentType,
          body: r.comment.body,
          likesCount: r.comment.likesCount,
          likedByMe: likedCommentSet.has(r.comment.id),
          createdAt: r.comment.createdAt.toISOString(),
          author: {
            id: r.author.id,
            username: r.author.username,
            name: formatAuthorName(r.author.firstName, r.author.lastName, r.author.username),
            headline: r.author.headline,
          },
        });
        commentsByPost.set(postId, list);
      }

      for (const r of replyRows) {
        const parent = topCommentById.get(r.comment.targetId);
        if (!parent) continue;
        const postId = parent.targetId;
        const list = commentsByPost.get(postId) ?? [];
        list.push({
          id: r.comment.publicId,
          postId: postPublicIdById.get(postId) ?? '',
          parentCommentId: parent.publicId,
          commentType: r.comment.commentType,
          body: r.comment.body,
          likesCount: r.comment.likesCount,
          likedByMe: likedCommentSet.has(r.comment.id),
          createdAt: r.comment.createdAt.toISOString(),
          author: {
            id: r.author.id,
            username: r.author.username,
            name: formatAuthorName(r.author.firstName, r.author.lastName, r.author.username),
            headline: r.author.headline,
          },
        });
        commentsByPost.set(postId, list);
      }

      return {
        posts: Array.from(dedupedPosts.values()).map((entry) => {
          const primaryChannel =
            entry.channels.find((c) => c.id === entry.post.channelId) ?? entry.channels[0]!;
          const effectiveReactions = resolveEffectiveReactions(
            primaryChannel.policyConfig,
            normalizePostPolicy(entry.postPolicyConfig),
          );
          const rawComments = commentsByPost.get(entry.post.id) ?? [];

          return {
            id: entry.post.publicId,
            channelId: primaryChannel.publicId,
            channelName: primaryChannel.name,
            channelIds: entry.channels.map((c) => c.publicId),
            channelNames: entry.channels.map((c) => c.name),
            postType: entry.post.postType,
            title: entry.post.title,
            body: entry.post.body,
            topicTag: entry.post.topicTag,
            isPinned: entry.isPinned,
            likesCount: effectiveReactions.showLikeCount ? entry.post.likesCount : null,
            commentsCount: effectiveReactions.showCommentCount ? entry.post.commentsCount : null,
            likedByMe: likedPostSet.has(entry.post.id),
            policyId: entry.postPolicyPublicId ?? null,
            effectiveReactions,
            attachments: attachmentsByPost.get(entry.post.id) ?? [],
            comments: rawComments.map((c) => ({
              ...c,
              likesCount: effectiveReactions.showLikeCount ? c.likesCount : null,
            })),
            createdAt: entry.post.createdAt.toISOString(),
            author: {
              id: entry.author.id,
              username: entry.author.username,
              name: formatAuthorName(
                entry.author.firstName,
                entry.author.lastName,
                entry.author.username,
              ),
              headline: entry.author.headline,
            },
          };
        }),
      };
    },
  );

  typed.post(
    '/posts',
    {
      schema: {
        tags: ['Community'],
        summary:
          'Create a community post in one or more channels (enforces channel policies & broadcasts live)',
        security: [{ bearerAuth: [] }],
        body: z.object({
          channelIds: z.array(z.string().uuid()).min(1).max(10),
          postType: z.string().min(1).max(40).optional(),
          title: z.string().max(200).default(''),
          body: z.string().max(5000).default(''),
          topicTag: z.string().max(60).nullable().optional(),
          policyId: z.string().uuid().nullable().optional(),
          attachmentIds: z.array(z.string().uuid()).max(10).default([]),
        }),
        response: {
          201: z.object({
            post: postSchema,
          }),
        },
      },
    },
    async (request, reply) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const { userId, publicId: userPublicId, username, maxRank } = request.authUser;
      const targetChannels = await loadAccessibleChannels(maxRank, request.body.channelIds);

      if (targetChannels.length !== new Set(request.body.channelIds).size) {
        throw new AppError(403, 'FORBIDDEN', 'One or more target channels are inaccessible');
      }

      const uploadedAttachments =
        request.body.attachmentIds.length > 0
          ? await db
              .select()
              .from(attachments)
              .where(
                and(
                  inArray(attachments.publicId, request.body.attachmentIds),
                  eq(attachments.uploadedBy, userId),
                  isNull(attachments.targetType),
                  isNull(attachments.deletedAt),
                ),
              )
          : [];

      if (uploadedAttachments.length !== request.body.attachmentIds.length) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid or already bound attachment ID');
      }

      for (const ch of targetChannels) {
        assertPostMatchesChannelPolicy(ch.name, ch.minWriteRoleRank, maxRank, ch.policyConfig, {
          title: request.body.title,
          body: request.body.body,
          attachments: uploadedAttachments,
        });
      }

      const primaryChannel = targetChannels[0]!;
      let postPolicyRow: { id: number; publicId: string; config: unknown } | null = null;
      if (request.body.policyId) {
        if (!primaryChannel.policyConfig.reactions.childOverridable && maxRank < 100) {
          throw new AppError(
            403,
            'FORBIDDEN',
            `Channel #${primaryChannel.name} locks reaction settings and forbids post overrides`,
          );
        }
        const [foundPolicy] = await db
          .select()
          .from(policies)
          .where(
            and(
              eq(policies.publicId, request.body.policyId),
              eq(policies.policyType, 'post'),
              isNull(policies.deletedAt),
            ),
          )
          .limit(1);
        if (!foundPolicy) {
          throw new AppError(404, 'NOT_FOUND', 'Post policy not found');
        }
        postPolicyRow = foundPolicy;
      }

      const [insertedPost] = await db
        .insert(posts)
        .values({
          channelId: primaryChannel.id,
          authorId: userId,
          policyId: postPolicyRow?.id ?? null,
          postType: request.body.postType ?? 'discussion',
          title: request.body.title.trim(),
          body: request.body.body.trim(),
          topicTag: request.body.topicTag?.trim() || null,
          isPinned: false,
        })
        .returning();

      if (!insertedPost) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create post');
      }

      await db.insert(channelPosts).values(
        targetChannels.map((ch) => ({
          channelId: ch.id,
          postId: insertedPost.id,
          isPinned: false,
        })),
      );

      for (let idx = 0; idx < uploadedAttachments.length; idx++) {
        const att = uploadedAttachments[idx]!;
        await db
          .update(attachments)
          .set({ targetType: 'post', targetId: insertedPost.id, position: idx + 1 })
          .where(eq(attachments.id, att.id));
      }

      const [profile] = await db
        .select({
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
          headline: userProfiles.headline,
        })
        .from(userProfiles)
        .where(eq(userProfiles.userId, userId))
        .limit(1);

      const effectiveReactions = resolveEffectiveReactions(
        primaryChannel.policyConfig,
        postPolicyRow ? normalizePostPolicy(postPolicyRow.config as never) : null,
      );

      const responsePost: z.infer<typeof postSchema> = {
        id: insertedPost.publicId,
        channelId: primaryChannel.publicId,
        channelName: primaryChannel.name,
        channelIds: targetChannels.map((c) => c.publicId),
        channelNames: targetChannels.map((c) => c.name),
        postType: insertedPost.postType,
        title: insertedPost.title,
        body: insertedPost.body,
        topicTag: insertedPost.topicTag,
        isPinned: false,
        likesCount: effectiveReactions.showLikeCount ? 0 : null,
        commentsCount: effectiveReactions.showCommentCount ? 0 : null,
        likedByMe: false,
        policyId: postPolicyRow?.publicId ?? null,
        effectiveReactions,
        attachments: uploadedAttachments.map((a) => ({
          id: a.publicId,
          fileName: a.fileName,
          mimeType: a.mimeType,
          title: a.title,
        })),
        comments: [],
        createdAt: insertedPost.createdAt.toISOString(),
        author: {
          id: userPublicId,
          username,
          name: formatAuthorName(profile?.firstName, profile?.lastName, username),
          headline: profile?.headline ?? null,
        },
      };

      broadcastCommunityEvent(
        targetChannels.map((c) => ({
          channelId: c.publicId,
          requiredRank: Math.max(c.sectionMinRank, c.minRoleRank),
        })),
        {
          type: 'post:created',
          channelIds: targetChannels.map((c) => c.publicId),
          post: responsePost,
        },
      );

      return reply.code(201).send({ post: responsePost });
    },
  );

  typed.patch(
    '/posts/:postId/policy',
    {
      schema: {
        tags: ['Community'],
        summary: 'Attach or clear a post-level reaction policy override',
        security: [{ bearerAuth: [] }],
        params: z.object({ postId: z.string().uuid() }),
        body: z.object({ policyId: z.string().uuid().nullable() }),
        response: {
          200: z.object({
            policyId: z.string().uuid().nullable(),
            effectiveReactions: effectiveReactionsSchema,
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const ctx = await loadPostAccessContext(request.params.postId, request.authUser.maxRank);
      const isAdmin = request.authUser.maxRank >= 100;
      const isAuthor = ctx.post.authorId === request.authUser.userId;

      if (!isAdmin && !isAuthor) {
        throw new AppError(403, 'FORBIDDEN', 'Only the post author or an admin can update policy');
      }
      if (!ctx.channelPolicy.reactions.childOverridable && !isAdmin) {
        throw new AppError(403, 'FORBIDDEN', 'Parent channel policy does not allow post overrides');
      }

      let nextPolicyId: number | null = null;
      let nextOverride = null;
      if (request.body.policyId) {
        const [found] = await db
          .select()
          .from(policies)
          .where(
            and(
              eq(policies.publicId, request.body.policyId),
              eq(policies.policyType, 'post'),
              isNull(policies.deletedAt),
            ),
          )
          .limit(1);
        if (!found) {
          throw new AppError(404, 'NOT_FOUND', 'Post policy not found');
        }
        nextPolicyId = found.id;
        nextOverride = normalizePostPolicy(found.config);
      }

      await db.update(posts).set({ policyId: nextPolicyId }).where(eq(posts.id, ctx.post.id));

      const effectiveReactions = resolveEffectiveReactions(ctx.channelPolicy, nextOverride);

      broadcastCommunityEvent(ctx.allGates, {
        type: 'post:policy_updated',
        postId: ctx.post.publicId,
        channelIds: ctx.allGates.map((g) => g.channelId),
      });

      return {
        policyId: request.body.policyId,
        effectiveReactions,
      };
    },
  );

  typed.post(
    '/posts/:postId/comments',
    {
      schema: {
        tags: ['Community'],
        summary: 'Add a comment or nested reply to a post (broadcasts live)',
        security: [{ bearerAuth: [] }],
        params: z.object({ postId: z.string().uuid() }),
        body: z.object({
          body: z.string().trim().min(1).max(2000),
          parentCommentId: z.string().uuid().optional(),
          commentType: z.enum(['comment', 'qna']).default('comment'),
        }),
        response: {
          201: z.object({
            comment: commentSchema,
            commentsCount: z.number().int().nullable(),
          }),
        },
      },
    },
    async (request, reply) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const ctx = await loadPostAccessContext(request.params.postId, request.authUser.maxRank);
      if (!ctx.effectiveReactions.allowComments) {
        throw new AppError(403, 'FORBIDDEN', 'Comments are disabled on this post');
      }

      let targetType: 'post' | 'comment' = 'post';
      let targetId = ctx.post.id;
      let parentAuthorId: number | null = null;

      if (request.body.parentCommentId) {
        const [parentComment] = await db
          .select()
          .from(comments)
          .where(
            and(eq(comments.publicId, request.body.parentCommentId), isNull(comments.deletedAt)),
          )
          .limit(1);
        if (!parentComment) {
          throw new AppError(404, 'NOT_FOUND', 'Parent comment not found');
        }
        targetType = 'comment';
        targetId = parentComment.id;
        parentAuthorId = parentComment.authorId;
      }

      const [inserted] = await db
        .insert(comments)
        .values({
          authorId: request.authUser.userId,
          targetType,
          targetId,
          commentType: request.body.commentType,
          body: request.body.body,
        })
        .returning();

      if (!inserted) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create comment');
      }

      const [updatedPost] = await db
        .update(posts)
        .set({ commentsCount: sql`${posts.commentsCount} + 1` })
        .where(eq(posts.id, ctx.post.id))
        .returning({ commentsCount: posts.commentsCount });

      const [profile] = await db
        .select({
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
          headline: userProfiles.headline,
        })
        .from(userProfiles)
        .where(eq(userProfiles.userId, request.authUser.userId))
        .limit(1);

      const commentPayload: z.infer<typeof commentSchema> = {
        id: inserted.publicId,
        postId: ctx.post.publicId,
        parentCommentId: request.body.parentCommentId ?? null,
        commentType: inserted.commentType,
        body: inserted.body,
        likesCount: ctx.effectiveReactions.showLikeCount ? 0 : null,
        likedByMe: false,
        createdAt: inserted.createdAt.toISOString(),
        author: {
          id: request.authUser.publicId,
          username: request.authUser.username,
          name: formatAuthorName(profile?.firstName, profile?.lastName, request.authUser.username),
          headline: profile?.headline ?? null,
        },
      };

      broadcastCommunityEvent(ctx.allGates, {
        type: 'comment:created',
        postId: ctx.post.publicId,
        comment: commentPayload,
      });

      const notifyUserIds = new Set<number>();
      if (ctx.post.authorId !== request.authUser.userId) {
        notifyUserIds.add(ctx.post.authorId);
      }
      if (parentAuthorId && parentAuthorId !== request.authUser.userId) {
        notifyUserIds.add(parentAuthorId);
      }
      await createAndBroadcastNotifications(
        Array.from(notifyUserIds).map((uid) => ({
          userId: uid,
          type: parentAuthorId && uid === parentAuthorId ? 'reply' : 'comment',
          title:
            parentAuthorId && uid === parentAuthorId
              ? `${commentPayload.author.name} replied to your comment`
              : `${commentPayload.author.name} commented on your post`,
          body: request.body.body.slice(0, 120),
          linkPath: `/community?channel=${ctx.primaryChannelPublicId}`,
        })),
      );

      return reply.code(201).send({
        comment: commentPayload,
        commentsCount: ctx.effectiveReactions.showCommentCount
          ? (updatedPost?.commentsCount ?? ctx.post.commentsCount + 1)
          : null,
      });
    },
  );

  typed.post(
    '/posts/:postId/like',
    {
      schema: {
        tags: ['Community'],
        summary: 'Toggle like on a post (broadcasts live)',
        security: [{ bearerAuth: [] }],
        params: z.object({ postId: z.string().uuid() }),
        response: {
          200: z.object({
            liked: z.boolean(),
            likesCount: z.number().int().nullable(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const ctx = await loadPostAccessContext(request.params.postId, request.authUser.maxRank);
      if (!ctx.effectiveReactions.allowLikes) {
        throw new AppError(403, 'FORBIDDEN', 'Reactions are disabled on this post');
      }

      const result = await toggleTargetLike(
        request.authUser.userId,
        request.authUser.publicId,
        'post',
        ctx.post.id,
        ctx.post.publicId,
        ctx.allGates,
      );

      if (result.liked && ctx.post.authorId !== request.authUser.userId) {
        await createAndBroadcastNotifications([
          {
            userId: ctx.post.authorId,
            type: 'like',
            title: `${request.authUser.username} liked your post`,
            body: ctx.post.title || ctx.post.body.slice(0, 100),
            linkPath: `/community?channel=${ctx.primaryChannelPublicId}`,
          },
        ]);
      }

      return {
        liked: result.liked,
        likesCount: ctx.effectiveReactions.showLikeCount ? result.likesCount : null,
      };
    },
  );

  typed.post(
    '/comments/:commentId/like',
    {
      schema: {
        tags: ['Community'],
        summary: 'Toggle like on a comment (broadcasts live)',
        security: [{ bearerAuth: [] }],
        params: z.object({ commentId: z.string().uuid() }),
        response: {
          200: z.object({
            liked: z.boolean(),
            likesCount: z.number().int().nullable(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [commentRow] = await db
        .select()
        .from(comments)
        .where(and(eq(comments.publicId, request.params.commentId), isNull(comments.deletedAt)))
        .limit(1);

      if (!commentRow) {
        throw new AppError(404, 'NOT_FOUND', 'Comment not found');
      }

      let rootPostId = commentRow.targetType === 'post' ? commentRow.targetId : null;
      if (commentRow.targetType === 'comment') {
        const [parent] = await db
          .select({ targetType: comments.targetType, targetId: comments.targetId })
          .from(comments)
          .where(eq(comments.id, commentRow.targetId))
          .limit(1);
        if (parent?.targetType === 'post') rootPostId = parent.targetId;
      }

      let gates: ChannelAccessGate[] = [];
      let showLikeCount = true;
      if (rootPostId) {
        const [postRow] = await db
          .select({ publicId: posts.publicId })
          .from(posts)
          .where(eq(posts.id, rootPostId))
          .limit(1);
        if (postRow) {
          const ctx = await loadPostAccessContext(postRow.publicId, request.authUser.maxRank);
          if (!ctx.effectiveReactions.allowLikes) {
            throw new AppError(403, 'FORBIDDEN', 'Reactions are disabled on this post');
          }
          gates = ctx.allGates;
          showLikeCount = ctx.effectiveReactions.showLikeCount;
        }
      }

      const result = await toggleTargetLike(
        request.authUser.userId,
        request.authUser.publicId,
        'comment',
        commentRow.id,
        commentRow.publicId,
        gates,
      );

      return {
        liked: result.liked,
        likesCount: showLikeCount ? result.likesCount : null,
      };
    },
  );
}
