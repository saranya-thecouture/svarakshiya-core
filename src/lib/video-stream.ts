import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { s3Client } from './s3.js';

const execFileAsync = promisify(execFile);

export type VideoStreamProvider = 'local' | 'bunny';
export type VideoStreamType = 'hls' | 'mp4';

export interface LessonPlaybackResult {
  provider: VideoStreamProvider | 'external';
  streamType: VideoStreamType;
  playbackUrl: string;
  expiresAt: string | null;
}

export interface LessonVideoUploadInit {
  provider: VideoStreamProvider;
  method: 'PUT' | 'TUS';
  uploadUrl: string;
  videoProviderId: string;
  headers: Record<string, string>;
}

const PLAYBACK_TTL_SECONDS = 3600;
const UPLOAD_TTL_SECONDS = 900;

export function getVideoStreamProvider(): VideoStreamProvider {
  if (env.VIDEO_STREAM_PROVIDER) return env.VIDEO_STREAM_PROVIDER;
  if (env.BUNNY_STREAM_LIBRARY_ID && env.BUNNY_STREAM_API_KEY && env.BUNNY_STREAM_CDN_HOSTNAME) {
    return 'bunny';
  }
  return 'local';
}

function isBunnyStreamAllowedInEnv(): boolean {
  const isProduction = env.VERCEL_ENV
    ? env.VERCEL_ENV === 'production'
    : env.NODE_ENV === 'production';
  return isProduction || env.ALLOW_STAGE_BUNNY_STREAM;
}

function signBunnyUrl(
  cdnHostname: string,
  videoGuid: string,
  tokenKey?: string,
): {
  url: string;
  expiresAt: string | null;
} {
  const cleanHost = cdnHostname.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const cleanGuid = videoGuid.replace(/^\/+|\/+$/g, '');
  const playlistPath = `/${cleanGuid}/playlist.m3u8`;

  if (!tokenKey) {
    return { url: `https://${cleanHost}${playlistPath}`, expiresAt: null };
  }

  const expires = Math.floor(Date.now() / 1000) + PLAYBACK_TTL_SECONDS;
  const tokenPath = `/${cleanGuid}/`;
  const hashable = `${tokenKey}${tokenPath}${expires}token_path=${tokenPath}`;
  const token = crypto
    .createHash('sha256')
    .update(hashable)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const encodedPath = encodeURIComponent(tokenPath);
  return {
    url: `https://${cleanHost}/bcdn_token=${token}&expires=${expires}&token_path=${encodedPath}${playlistPath}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

function computeLocalHlsSig(lessonPublicId: string, file: string, exp: number): string {
  return crypto
    .createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update(`${lessonPublicId}:${file}:${exp}`)
    .digest('hex');
}

export function signLocalHlsUrl(
  lessonPublicId: string,
  file: string,
  apiBaseUrl: string,
): { url: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + PLAYBACK_TTL_SECONDS;
  const sig = computeLocalHlsSig(lessonPublicId, file, exp);
  const cleanBase = apiBaseUrl.replace(/\/+$/, '');
  return {
    url: `${cleanBase}/api/v1/courses/local-hls/${encodeURIComponent(lessonPublicId)}/${encodeURIComponent(file)}?exp=${exp}&sig=${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifyLocalHlsSignature(
  lessonPublicId: string,
  file: string,
  exp: number,
  sig: string,
): boolean {
  if (!Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) return false;
  const expected = computeLocalHlsSig(lessonPublicId, file, exp);
  if (sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

export async function getLocalHlsManifest(input: {
  lessonPublicId: string;
  file: string;
  apiBaseUrl: string;
}): Promise<string> {
  const safeFile = path.posix.basename(input.file);
  const key = `videos/${input.lessonPublicId}/hls/${safeFile}`;
  const obj = await s3Client.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
    }),
  );

  const raw = await obj.Body?.transformToString();
  if (!raw) {
    throw new AppError(404, 'NOT_FOUND', 'HLS playlist not found');
  }

  const lines = raw.split(/\r?\n/);
  const rewritten = await Promise.all(
    lines.map(async (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;

      const childName = path.posix.basename(trimmed);
      if (childName.endsWith('.m3u8')) {
        return signLocalHlsUrl(input.lessonPublicId, childName, input.apiBaseUrl).url;
      }

      const segCmd = new GetObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: `videos/${input.lessonPublicId}/hls/${childName}`,
      });
      return getSignedUrl(
        s3Client as unknown as Parameters<typeof getSignedUrl>[0],
        segCmd as unknown as Parameters<typeof getSignedUrl>[1],
        { expiresIn: PLAYBACK_TTL_SECONDS },
      );
    }),
  );

  return rewritten.join('\n');
}

export async function transcodeLocalVideoToHls(input: {
  lessonPublicId: string;
  sourceKey: string;
}): Promise<string> {
  if (input.sourceKey.toLowerCase().endsWith('.m3u8')) {
    return input.sourceKey;
  }

  const jobId = `${input.lessonPublicId}-${Date.now()}`;
  const workRoot = path.resolve(process.cwd(), '.tmp-transcode');
  const jobDir = path.join(workRoot, jobId);
  await fs.mkdir(jobDir, { recursive: true });

  try {
    const obj = await s3Client.send(
      new GetObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: input.sourceKey,
      }),
    );
    if (!obj.Body) return input.sourceKey;

    const bytes = await obj.Body.transformToByteArray();
    const inputPath = path.join(jobDir, 'input.mp4');
    await fs.writeFile(inputPath, bytes);

    const containerDir = `/work/${jobId}`;
    await execFileAsync('docker', [
      'exec',
      'svarakshiya-ffmpeg',
      'ffmpeg',
      '-loglevel',
      'error',
      '-y',
      '-i',
      `${containerDir}/input.mp4`,
      '-vf',
      'scale=-2:720',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-hls_time',
      '3',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      `${containerDir}/720p_%03d.ts`,
      `${containerDir}/720p.m3u8`,
      '-vf',
      'scale=-2:480',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-hls_time',
      '3',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      `${containerDir}/480p_%03d.ts`,
      `${containerDir}/480p.m3u8`,
    ]);

    const masterContent = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
      '720p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480',
      '480p.m3u8',
      '',
    ].join('\n');
    await fs.writeFile(path.join(jobDir, 'master.m3u8'), masterContent, 'utf8');

    const files = await fs.readdir(jobDir);
    const hlsPrefix = `videos/${input.lessonPublicId}/hls`;
    await Promise.all(
      files
        .filter((f) => f.endsWith('.m3u8') || f.endsWith('.ts'))
        .map(async (f) => {
          const body = await fs.readFile(path.join(jobDir, f));
          await s3Client.send(
            new PutObjectCommand({
              Bucket: env.S3_BUCKET,
              Key: `${hlsPrefix}/${f}`,
              Body: body,
              ContentType: f.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
            }),
          );
        }),
    );

    return `${hlsPrefix}/master.m3u8`;
  } catch (err) {
    console.warn('Local FFmpeg HLS transcode skipped/failed, falling back to MP4:', err);
    return input.sourceKey;
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function getLessonPlayback(
  videoProviderId: string | null,
  options?: { lessonPublicId?: string; apiBaseUrl?: string },
): Promise<LessonPlaybackResult | null> {
  if (!videoProviderId) return null;

  if (videoProviderId.startsWith('http://') || videoProviderId.startsWith('https://')) {
    return {
      provider: 'external',
      streamType: videoProviderId.toLowerCase().includes('.m3u8') ? 'hls' : 'mp4',
      playbackUrl: videoProviderId,
      expiresAt: null,
    };
  }

  const provider = getVideoStreamProvider();

  if (provider === 'bunny') {
    if (!isBunnyStreamAllowedInEnv()) {
      return null;
    }
    if (!env.BUNNY_STREAM_CDN_HOSTNAME) {
      throw new AppError(
        500,
        'VIDEO_STREAM_MISCONFIGURED',
        'BUNNY_STREAM_CDN_HOSTNAME is not configured',
      );
    }
    const { url, expiresAt } = signBunnyUrl(
      env.BUNNY_STREAM_CDN_HOSTNAME,
      videoProviderId,
      env.BUNNY_STREAM_TOKEN_KEY,
    );
    return {
      provider: 'bunny',
      streamType: 'hls',
      playbackUrl: url,
      expiresAt,
    };
  }

  if (
    videoProviderId.toLowerCase().endsWith('.m3u8') &&
    options?.lessonPublicId &&
    options?.apiBaseUrl
  ) {
    const file = path.posix.basename(videoProviderId);
    const { url, expiresAt } = signLocalHlsUrl(options.lessonPublicId, file, options.apiBaseUrl);
    return {
      provider: 'local',
      streamType: 'hls',
      playbackUrl: url,
      expiresAt,
    };
  }

  const command = new GetObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: videoProviderId,
  });
  const playbackUrl = await getSignedUrl(
    s3Client as unknown as Parameters<typeof getSignedUrl>[0],
    command as unknown as Parameters<typeof getSignedUrl>[1],
    {
      expiresIn: PLAYBACK_TTL_SECONDS,
    },
  );

  return {
    provider: 'local',
    streamType: videoProviderId.toLowerCase().endsWith('.m3u8') ? 'hls' : 'mp4',
    playbackUrl,
    expiresAt: new Date(Date.now() + PLAYBACK_TTL_SECONDS * 1000).toISOString(),
  };
}

export async function initLessonVideoUpload(input: {
  lessonPublicId: string;
  title: string;
  filename: string;
  contentType: string;
}): Promise<LessonVideoUploadInit> {
  const provider = getVideoStreamProvider();

  if (provider === 'bunny') {
    if (!isBunnyStreamAllowedInEnv()) {
      throw new AppError(
        403,
        'STREAM_LOCKED_IN_STAGE',
        'Bunny Stream is locked in non-production. Set ALLOW_STAGE_BUNNY_STREAM=true to test.',
      );
    }
    const libraryId = env.BUNNY_STREAM_LIBRARY_ID;
    const apiKey = env.BUNNY_STREAM_API_KEY;
    if (!libraryId || !apiKey) {
      throw new AppError(
        500,
        'VIDEO_STREAM_MISCONFIGURED',
        'Bunny Stream credentials are not configured',
      );
    }

    const createRes = await fetch(
      `https://video.bunnycdn.com/library/${encodeURIComponent(libraryId)}/videos`,
      {
        method: 'POST',
        headers: {
          AccessKey: apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ title: input.title }),
      },
    );

    if (!createRes.ok) {
      const errBody = await createRes.text().catch(() => '');
      throw new AppError(
        502,
        'BUNNY_STREAM_ERROR',
        `Failed to initialize Bunny Stream video (${createRes.status}): ${errBody}`,
      );
    }

    const created = (await createRes.json()) as { guid?: string };
    if (!created.guid) {
      throw new AppError(502, 'BUNNY_STREAM_ERROR', 'Bunny Stream did not return a video guid');
    }

    const expirationTime = Math.floor(Date.now() / 1000) + UPLOAD_TTL_SECONDS;
    const signature = crypto
      .createHash('sha256')
      .update(`${libraryId}${apiKey}${expirationTime}${created.guid}`)
      .digest('hex');

    return {
      provider: 'bunny',
      method: 'TUS',
      uploadUrl: 'https://video.bunnycdn.com/tusupload',
      videoProviderId: created.guid,
      headers: {
        AuthorizationSignature: signature,
        AuthorizationExpire: String(expirationTime),
        VideoId: created.guid,
        LibraryId: libraryId,
      },
    };
  }

  const safeFilename = input.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `videos/${input.lessonPublicId}/${Date.now()}-${safeFilename}`;
  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: key,
    ContentType: input.contentType,
  });
  const uploadUrl = await getSignedUrl(
    s3Client as unknown as Parameters<typeof getSignedUrl>[0],
    command as unknown as Parameters<typeof getSignedUrl>[1],
    {
      expiresIn: UPLOAD_TTL_SECONDS,
    },
  );

  return {
    provider: 'local',
    method: 'PUT',
    uploadUrl,
    videoProviderId: key,
    headers: {
      'Content-Type': input.contentType,
    },
  };
}
