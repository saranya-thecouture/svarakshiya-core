import https from 'node:https';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { env } from '../config/env.js';

const isLocalHttps =
  env.NODE_ENV === 'development' && Boolean(env.S3_ENDPOINT?.startsWith('https://localhost'));

export const s3Client = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT,
  forcePathStyle: Boolean(env.S3_ENDPOINT),
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
  ...(isLocalHttps
    ? {
        requestHandler: new NodeHttpHandler({
          httpsAgent: new https.Agent({ rejectUnauthorized: false }),
        }),
      }
    : {}),
});

/**
 * Ensures the configured S3 bucket exists (used for local MinIO auto-setup on startup).
 */
export async function ensureBucketExists(): Promise<void> {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET }));
  } catch (error) {
    const statusCode =
      typeof error === 'object' && error !== null && '$metadata' in error
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        : undefined;

    if (statusCode === 404 || statusCode === 400 || statusCode === undefined) {
      await s3Client.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
    } else {
      throw error;
    }
  }

  const allowedOrigins = env.CORS_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  try {
    await s3Client.send(
      new PutBucketCorsCommand({
        Bucket: env.S3_BUCKET,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : ['*'],
              AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
  } catch {
    // Some S3 providers (e.g., certain managed buckets) manage CORS externally
  }
}
