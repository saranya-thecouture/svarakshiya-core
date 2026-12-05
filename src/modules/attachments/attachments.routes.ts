import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { attachments, courseAttachments, courses } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { s3Client } from '../../lib/s3.js';

export async function attachmentsRoutes(app: FastifyInstance): Promise<void> {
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

      const [linkedCourse] = await db
        .select({
          minRoleRank: courses.minRoleRank,
        })
        .from(courseAttachments)
        .innerJoin(courses, eq(courseAttachments.courseId, courses.id))
        .where(
          and(
            eq(courseAttachments.attachmentId, attachment.id),
            isNull(courseAttachments.deletedAt),
            isNull(courses.deletedAt),
          ),
        )
        .limit(1);

      if (linkedCourse && linkedCourse.minRoleRank > request.authUser.maxRank) {
        throw new AppError(403, 'FORBIDDEN', 'Your current tier cannot access this resource');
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
}
