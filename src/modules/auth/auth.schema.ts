import { z } from 'zod';

import { phoneSchema } from '../../lib/phone.js';

export const registerBodySchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  username: z
    .string()
    .trim()
    .min(3)
    .max(30)
    .regex(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores')
    .toLowerCase(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(100),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).optional(),
  phone: phoneSchema.optional(),
});

export const loginBodySchema = z.object({
  identifier: z.string().trim().min(1, 'Email or username is required'),
  password: z.string().min(1),
  deviceInfo: z.string().max(200).optional(),
});

export const googleAuthBodySchema = z.object({
  idToken: z.string().min(1, 'Google ID token is required'),
  deviceInfo: z.string().max(200).optional(),
});

export const googleLinkBodySchema = z.object({
  idToken: z.string().min(1, 'Google ID token is required'),
  password: z.string().min(1, 'Existing account password is required to link Google'),
  deviceInfo: z.string().max(200).optional(),
});

export const refreshBodySchema = z.object({
  refreshToken: z.string().min(1),
  deviceInfo: z.string().max(200).optional(),
});

export const logoutBodySchema = z.object({
  refreshToken: z.string().min(1),
});

export const authTokensResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  user: z.object({
    id: z.string().uuid(),
    username: z.string(),
    email: z.string().email(),
    firstName: z.string(),
    lastName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    roles: z.array(
      z.object({
        slug: z.string(),
        name: z.string(),
        rank: z.number(),
      }),
    ),
    permissions: z.array(z.string()),
    maxRank: z.number(),
  }),
});

export const meResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    username: z.string(),
    email: z.string().email(),
    phone: z.string().nullable(),
    isActive: z.boolean(),
    lastLoginAt: z.string().nullable(),
  }),
  profile: z.object({
    firstName: z.string(),
    lastName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    headline: z.string().nullable(),
    bio: z.string().nullable(),
    location: z.string().nullable(),
    dateOfBirth: z.string().nullable(),
    gender: z.enum(['Male', 'Female', 'Other']).nullable(),
    city: z.string().nullable(),
    state: z.string().nullable(),
    country: z.string().nullable(),
    completionPercent: z.number().int().min(0).max(100),
    socialLinks: z.record(z.string(), z.string()).nullable(),
    isPublic: z.boolean(),
  }),
  roles: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      rank: z.number(),
    }),
  ),
  permissions: z.array(z.string()),
  maxRank: z.number(),
});

/**
 * Fields a user may change about themselves. Everything else on the profile
 * (roles, tier, email, username) is set elsewhere and is not editable here.
 */
export const updateMeBodySchema = z.object({
  firstName: z.string().trim().min(1, 'Enter your first name').max(50).optional(),
  lastName: z.string().trim().max(50).nullable().optional(),
  bio: z.string().trim().max(2000).nullable().optional(),
  avatarKey: z.string().trim().min(1).max(500).nullable().optional(),
  dateOfBirth: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format')
    .nullable()
    .optional(),
  gender: z.enum(['Male', 'Female', 'Other']).nullable().optional(),
  city: z.string().trim().min(1).max(100).nullable().optional(),
  state: z.string().trim().min(1).max(100).nullable().optional(),
  country: z.string().trim().min(1).max(100).nullable().optional(),
});

export const avatarUploadBodySchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024, 'Image must be 5 MB or smaller'),
});

export type AvatarUploadBody = z.infer<typeof avatarUploadBodySchema>;

export type UpdateMeBody = z.infer<typeof updateMeBodySchema>;
/** Registration's other outcome: the account exists, the session does not yet. */
export const verificationRequiredResponseSchema = z.object({
  verificationRequired: z.literal(true),
  email: z.string().email(),
  expiresAt: z.string(),
});

/**
 * Register answers with one shape or the other depending on whether signup OTP
 * is on. A union keeps the generated client honest about that, instead of
 * letting it assume tokens are always there.
 */
/** Sign-in answers the same way when the address is still unconfirmed. */
export const loginResponseSchema = z.union([
  authTokensResponseSchema,
  verificationRequiredResponseSchema,
]);

export const registerResponseSchema = z.union([
  authTokensResponseSchema,
  verificationRequiredResponseSchema,
]);

export const verifyEmailBodySchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code from your email'),
  deviceInfo: z.string().max(255).optional(),
});

export const resendVerificationBodySchema = z.object({
  email: z.string().trim().toLowerCase().email(),
});

export const resendVerificationResponseSchema = z.object({ sent: z.literal(true) });

export type VerifyEmailBody = z.infer<typeof verifyEmailBodySchema>;
export type ResendVerificationBody = z.infer<typeof resendVerificationBodySchema>;
export type RegisterBody = z.infer<typeof registerBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;
export type GoogleAuthBody = z.infer<typeof googleAuthBodySchema>;
export type GoogleLinkBody = z.infer<typeof googleLinkBodySchema>;
