import { z } from 'zod';
import type { ChannelPolicyConfig, PolicyConfig, PostPolicyConfig } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';

export const channelPolicyConfigSchema = z.object({
  posting: z.object({
    allowLearnerPosts: z.boolean(),
    requireTitle: z.boolean(),
    requireDescription: z.boolean(),
    minDescriptionLength: z.number().int().min(0).optional(),
    mediaRule: z.enum([
      'none',
      'optional',
      'photo_only',
      'photo_required',
      'video_required',
      'media_required',
    ]),
    maxAttachments: z.number().int().min(0).max(10),
  }),
  reactions: z.object({
    allowLikes: z.boolean(),
    allowComments: z.boolean(),
    showLikeCount: z.boolean(),
    showCommentCount: z.boolean(),
    childOverridable: z.boolean(),
  }),
});

export const postPolicyConfigSchema = z.object({
  allowLikes: z.boolean().optional(),
  allowComments: z.boolean().optional(),
  showLikeCount: z.boolean().optional(),
  showCommentCount: z.boolean().optional(),
});

export const effectiveReactionsSchema = z.object({
  allowLikes: z.boolean(),
  allowComments: z.boolean(),
  showLikeCount: z.boolean(),
  showCommentCount: z.boolean(),
  childOverridable: z.boolean(),
});

export type EffectiveReactions = z.infer<typeof effectiveReactionsSchema>;

export const DEFAULT_CHANNEL_POLICY: ChannelPolicyConfig = {
  posting: {
    allowLearnerPosts: true,
    requireTitle: false,
    requireDescription: true,
    minDescriptionLength: 1,
    mediaRule: 'optional',
    maxAttachments: 4,
  },
  reactions: {
    allowLikes: true,
    allowComments: true,
    showLikeCount: true,
    showCommentCount: true,
    childOverridable: true,
  },
};

/**
 * Normalizes a policy JSONB config into a complete ChannelPolicyConfig with safe defaults.
 */
export function normalizeChannelPolicy(raw?: PolicyConfig | null): ChannelPolicyConfig {
  const parsed = channelPolicyConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_CHANNEL_POLICY;
}

/**
 * Normalizes an optional post-level reaction policy override.
 */
export function normalizePostPolicy(raw?: PolicyConfig | null): PostPolicyConfig | null {
  if (!raw) return null;
  const parsed = postPolicyConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Resolves effective reaction settings from a parent channel policy and optional post override.
 */
export function resolveEffectiveReactions(
  channelPolicy: ChannelPolicyConfig,
  postOverride?: PostPolicyConfig | null,
): EffectiveReactions {
  const base = channelPolicy.reactions;
  if (!base.childOverridable || !postOverride) {
    return { ...base };
  }
  return {
    allowLikes: postOverride.allowLikes ?? base.allowLikes,
    allowComments: postOverride.allowComments ?? base.allowComments,
    showLikeCount: postOverride.showLikeCount ?? base.showLikeCount,
    showCommentCount: postOverride.showCommentCount ?? base.showCommentCount,
    childOverridable: base.childOverridable,
  };
}

/**
 * Returns whether the user's rank permits creating posts in a channel under its policy.
 */
export function canUserPostInChannel(
  userMaxRank: number,
  channelMinWriteRank: number,
  channelPolicy: ChannelPolicyConfig,
): boolean {
  if (!channelPolicy.posting.allowLearnerPosts) {
    return userMaxRank >= 100;
  }
  return userMaxRank >= channelMinWriteRank;
}

/**
 * Validates post title, description, and attached MIME types against a channel's posting policy.
 */
export function assertPostMatchesChannelPolicy(
  channelName: string,
  channelMinWriteRank: number,
  userMaxRank: number,
  policy: ChannelPolicyConfig,
  input: {
    title: string;
    body: string;
    attachments: { mimeType: string }[];
  },
): void {
  if (!canUserPostInChannel(userMaxRank, channelMinWriteRank, policy)) {
    throw new AppError(403, 'FORBIDDEN', `Posting is restricted in #${channelName}`);
  }

  const { posting } = policy;
  const trimmedTitle = input.title.trim();
  const trimmedBody = input.body.trim();

  if (posting.requireTitle && trimmedTitle.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', `A title is required in #${channelName}`);
  }

  if (posting.requireDescription && trimmedBody.length === 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `A story/description is required in #${channelName}`,
    );
  }

  if (posting.minDescriptionLength && trimmedBody.length < posting.minDescriptionLength) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Description must be at least ${posting.minDescriptionLength} characters in #${channelName}`,
    );
  }

  if (input.attachments.length > posting.maxAttachments) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Maximum ${posting.maxAttachments} attachment(s) allowed in #${channelName}`,
    );
  }

  const photos = input.attachments.filter((a) => a.mimeType.startsWith('image/'));
  const videos = input.attachments.filter((a) => a.mimeType.startsWith('video/'));

  switch (posting.mediaRule) {
    case 'none':
      if (input.attachments.length > 0) {
        throw new AppError(400, 'VALIDATION_ERROR', `Attachments are disabled in #${channelName}`);
      }
      break;
    case 'photo_only':
      if (input.attachments.some((a) => !a.mimeType.startsWith('image/'))) {
        throw new AppError(400, 'VALIDATION_ERROR', `Only photos are allowed in #${channelName}`);
      }
      break;
    case 'photo_required':
      if (photos.length === 0 || input.attachments.some((a) => !a.mimeType.startsWith('image/'))) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `At least one photo (images only) is required in #${channelName}`,
        );
      }
      break;
    case 'video_required':
      if (videos.length === 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `A video attachment is required in #${channelName}`,
        );
      }
      break;
    case 'media_required':
      if (photos.length + videos.length === 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `A photo or video attachment is required in #${channelName}`,
        );
      }
      break;
    case 'optional':
      break;
  }
}
