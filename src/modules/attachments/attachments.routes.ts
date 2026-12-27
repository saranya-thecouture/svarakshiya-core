import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { and, eq, isNull, lte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import {
  attachments,
  channelPosts,
  channels,
  courses,
  lessons,
  modules,
  posts,
  sections,
} from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { canOpenContent, requireAuth } from '../../lib/rbac.js';
import { s3Client } from '../../lib/s3.js';

export async function attachmentsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/:attachmentId/url',
    {
      schema: {
        tags: ['Attachments'],
        summary: 'Generate a short-lived signed download URL for an authorized attachment',
        security: [{ bearerAuth: [] }],
        params: z.object({
          attachmentId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            url: z.string().url(),
            fileName: z.string(),
            mimeType: z.string(),
            expiresInSeconds: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const [attachment] = await db
        .select()
        .from(attachments)
        .where(
          and(eq(attachments.publicId, request.params.attachmentId), isNull(attachments.deletedAt)),
        )
        .limit(1);

      if (!attachment) {
        throw new AppError(404, 'NOT_FOUND', 'Attachment not found');
      }

      if (attachment.targetType === 'course' && attachment.targetId) {
        const [courseRow] = await db
          .select({ minRoleRank: courses.minRoleRank })
          .from(courses)
          .where(and(eq(courses.id, attachment.targetId), isNull(courses.deletedAt)))
          .limit(1);
        if (courseRow && !canOpenContent(request.authUser, courseRow.minRoleRank)) {
          throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this resource');
        }
      } else if (attachment.targetType === 'lesson' && attachment.targetId) {
        const [courseRow] = await db
          .select({ minRoleRank: courses.minRoleRank })
          .from(lessons)
          .innerJoin(modules, eq(lessons.moduleId, modules.id))
          .innerJoin(courses, eq(modules.courseId, courses.id))
          .where(and(eq(lessons.id, attachment.targetId), isNull(courses.deletedAt)))
          .limit(1);
        if (courseRow && !canOpenContent(request.authUser, courseRow.minRoleRank)) {
          throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this resource');
        }
      } else if (attachment.targetType === 'post' && attachment.targetId) {
        const [accessible] = await db
          .select({ id: channels.id })
          .from(channelPosts)
          .innerJoin(channels, eq(channelPosts.channelId, channels.id))
          .innerJoin(sections, eq(channels.sectionId, sections.id))
          .where(
            and(
              eq(channelPosts.postId, attachment.targetId),
              lte(sections.minRoleRank, request.authUser.maxRank),
              lte(channels.minRoleRank, request.authUser.maxRank),
              isNull(channelPosts.deletedAt),
              isNull(channels.deletedAt),
              isNull(sections.deletedAt),
            ),
          )
          .limit(1);

        if (!accessible) {
          const [legacyPost] = await db
            .select({ id: channels.id })
            .from(posts)
            .innerJoin(channels, eq(posts.channelId, channels.id))
            .innerJoin(sections, eq(channels.sectionId, sections.id))
            .where(
              and(
                eq(posts.id, attachment.targetId),
                lte(sections.minRoleRank, request.authUser.maxRank),
                lte(channels.minRoleRank, request.authUser.maxRank),
                isNull(posts.deletedAt),
              ),
            )
            .limit(1);
          if (!legacyPost) {
            throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this attachment');
          }
        }
      }

      const expiresInSeconds = 900;
      const command = new GetObjectCommand({
        Bucket: attachment.bucket,
        Key: attachment.objectKey,
        ResponseContentDisposition: `inline; filename="${attachment.fileName.replace(/"/g, '')}"`,
      });
      const url = await getSignedUrl(
        s3Client as unknown as Parameters<typeof getSignedUrl>[0],
        command as unknown as Parameters<typeof getSignedUrl>[1],
        { expiresIn: expiresInSeconds },
      );

      return {
        url,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        expiresInSeconds,
      };
    },
  );

  typed.post(
    '/presign',
    {
      schema: {
        tags: ['Attachments'],
        summary: 'Create a pending attachment record and return a presigned S3 upload URL',
        security: [{ bearerAuth: [] }],
        body: z.object({
          fileName: z.string().min(1).max(200),
          mimeType: z
            .string()
            .regex(/^(image|video)\/[a-zA-Z0-9.+-]+$|^application\/pdf$/, 'Unsupported MIME type'),
          sizeBytes: z
            .number()
            .int()
            .positive()
            .max(100 * 1024 * 1024),
        }),
        response: {
          201: z.object({
            attachmentId: z.string().uuid(),
            uploadUrl: z.string().url(),
            fileName: z.string(),
            mimeType: z.string(),
            expiresInSeconds: z.number().int(),
          }),
        },
      },
    },
    async (request, reply) => {
      if (!request.authUser) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const safeName = request.body.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectKey = `uploads/${request.authUser.userId}/${crypto.randomUUID()}-${safeName}`;

      const [inserted] = await db
        .insert(attachments)
        .values({
          bucket: env.S3_BUCKET,
          objectKey,
          fileName: request.body.fileName,
          mimeType: request.body.mimeType,
          sizeBytes: request.body.sizeBytes,
          uploadedBy: request.authUser.userId,
        })
        .returning();

      if (!inserted) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to allocate attachment');
      }

      const expiresInSeconds = 900;
      const command = new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: objectKey,
        ContentType: request.body.mimeType,
      });
      const uploadUrl = await getSignedUrl(
        s3Client as unknown as Parameters<typeof getSignedUrl>[0],
        command as unknown as Parameters<typeof getSignedUrl>[1],
        { expiresIn: expiresInSeconds },
      );

      return reply.code(201).send({
        attachmentId: inserted.publicId,
        uploadUrl,
        fileName: inserted.fileName,
        mimeType: inserted.mimeType,
        expiresInSeconds,
      });
    },
  );
}
