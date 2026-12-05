import { and, asc, desc, eq, inArray, isNull, lte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { channels, posts, sections, userProfiles, users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';

const channelSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  minRoleRank: z.number().int(),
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

const postSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  channelName: z.string(),
  postType: z.string(),
  title: z.string(),
  body: z.string(),
  topicTag: z.string().nullable(),
  isPinned: z.boolean(),
  likesCount: z.number().int(),
  commentsCount: z.number().int(),
  createdAt: z.string(),
  author: z.object({
    id: z.string().uuid(),
    username: z.string(),
    name: z.string(),
    headline: z.string().nullable(),
  }),
});

export async function communityRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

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
        .select()
        .from(channels)
        .where(
          and(
            inArray(channels.sectionId, sectionIds),
            lte(channels.minRoleRank, maxRank),
            isNull(channels.deletedAt),
          ),
        )
        .orderBy(asc(channels.position), asc(channels.id));

      const channelsBySection = new Map<number, z.infer<typeof channelSchema>[]>();
      for (const ch of channelRows) {
        const list = channelsBySection.get(ch.sectionId) ?? [];
        list.push({
          id: ch.publicId,
          slug: ch.slug,
          name: ch.name,
          description: ch.description,
          minRoleRank: ch.minRoleRank,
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

      const { maxRank } = request.authUser;
      const accessibleChannels = await db
        .select({
          id: channels.id,
          publicId: channels.publicId,
          name: channels.name,
        })
        .from(channels)
        .innerJoin(sections, eq(channels.sectionId, sections.id))
        .where(
          and(
            lte(sections.minRoleRank, maxRank),
            lte(channels.minRoleRank, maxRank),
            isNull(sections.deletedAt),
            isNull(channels.deletedAt),
            ...(request.query.channelId ? [eq(channels.publicId, request.query.channelId)] : []),
          ),
        );

      if (accessibleChannels.length === 0) {
        return { posts: [] };
      }

      const channelIds = accessibleChannels.map((c) => c.id);
      const channelById = new Map(accessibleChannels.map((c) => [c.id, c]));

      const rows = await db
        .select({
          post: posts,
          authorPublicId: users.publicId,
          username: users.username,
          firstName: userProfiles.firstName,
          lastName: userProfiles.lastName,
          headline: userProfiles.headline,
        })
        .from(posts)
        .innerJoin(users, eq(posts.authorId, users.id))
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .where(and(inArray(posts.channelId, channelIds), isNull(posts.deletedAt)))
        .orderBy(desc(posts.isPinned), desc(posts.createdAt));

      return {
        posts: rows.map(({ post, authorPublicId, username, firstName, lastName, headline }) => {
          const ch = channelById.get(post.channelId);
          const fullName = [firstName, lastName].filter(Boolean).join(' ').trim() || username;
          return {
            id: post.publicId,
            channelId: ch?.publicId ?? post.publicId,
            channelName: ch?.name ?? 'General',
            postType: post.postType,
            title: post.title,
            body: post.body,
            topicTag: post.topicTag,
            isPinned: post.isPinned,
            likesCount: post.likesCount,
            commentsCount: post.commentsCount,
            createdAt: post.createdAt.toISOString(),
            author: {
              id: authorPublicId,
              username,
              name: fullName,
              headline: headline ?? null,
            },
          };
        }),
      };
    },
  );
}
