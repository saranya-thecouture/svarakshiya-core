import { z } from 'zod';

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
  phone: z.string().trim().min(7).max(20).optional(),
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
});

export type UpdateMeBody = z.infer<typeof updateMeBodySchema>;
export type RegisterBody = z.infer<typeof registerBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;
export type GoogleAuthBody = z.infer<typeof googleAuthBodySchema>;
export type GoogleLinkBody = z.infer<typeof googleLinkBodySchema>;
