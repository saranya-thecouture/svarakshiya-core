import https from 'node:https';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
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
      return;
    }
    throw error;
  }
}
