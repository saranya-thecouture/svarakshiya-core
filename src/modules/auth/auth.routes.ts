import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../lib/rbac.js';
import {
  authTokensResponseSchema,
  avatarUploadBodySchema,
  googleAuthBodySchema,
  googleLinkBodySchema,
  loginBodySchema,
  loginResponseSchema,
  logoutBodySchema,
  meResponseSchema,
  refreshBodySchema,
  registerBodySchema,
  registerResponseSchema,
  resendVerificationBodySchema,
  resendVerificationResponseSchema,
  updateMeBodySchema,
  verifyEmailBodySchema,
} from './auth.schema.js';
import {
  createAvatarUploadUrl,
  getMeProfile,
  linkGoogleAccount,
  loginOrRegisterWithGoogle,
  loginWithPassword,
  registerWithPassword,
  resendSignupVerification,
  revokeRefreshToken,
  rotateRefreshToken,
  updateMeProfile,
  verifySignupEmail,
} from './auth.service.js';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/register',
    {
      // account spam from one address. Not lower: a cohort enrolling together
      // in one classroom shares an IP, and signup is also gated by the unique
      // email and, when the flag is on, by confirmation.
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user with email, username, password, and profile',
        body: registerBodySchema,
        response: {
          201: registerResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await registerWithPassword(request.body, request.headers['user-agent']);
      return reply.status(201).send(result);
    },
  );

  typed.post(
    '/verify-email',
    {
      // guessing a 6-digit code — the per-code counter (5 attempts, then the
      // code is burnt) is the real gate, and it is per code rather than per IP
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Confirm a signup with the 6-digit code emailed to the address',
        body: verifyEmailBodySchema,
        response: {
          200: authTokensResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await verifySignupEmail({
        ...request.body,
        deviceInfo: request.body.deviceInfo ?? request.headers['user-agent'],
      });
      return reply.status(200).send(result);
    },
  );

  typed.post(
    '/resend-verification',
    {
      // each one costs an email, but the per-account throttle (60s apart, 5
      // sends) already caps what any one person can spend
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Send the signup confirmation code again',
        body: resendVerificationBodySchema,
        response: {
          200: resendVerificationResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await resendSignupVerification(request.body);
      return reply.status(200).send(result);
    },
  );

  typed.post(
    '/login',
    {
      // password guessing from one address. The per-account lock (5 attempts)
      // is the real brute-force defence and is IP-independent, so this can stay
      // loose enough that a class signing in together is never turned away.
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Sign in with email or username and password',
        body: loginBodySchema,
        response: {
          200: loginResponseSchema,
        },
      },
    },
    async (request) =>
      loginWithPassword({
        ...request.body,
        deviceInfo: request.body.deviceInfo ?? request.headers['user-agent']?.slice(0, 200),
      }),
  );

  typed.post(
    '/google',
    {
      // token replay. Google verifies the token itself, so this is only a
      // ceiling on a misbehaving client.
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Sign in or register directly with Google ID token',
        body: googleAuthBodySchema,
        response: {
          200: authTokensResponseSchema,
        },
      },
    },
    async (request) =>
      loginOrRegisterWithGoogle({
        ...request.body,
        deviceInfo: request.body.deviceInfo ?? request.headers['user-agent']?.slice(0, 200),
      }),
  );

  typed.post(
    '/google/link',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Link Google account to an existing email/password account after password check',
        body: googleLinkBodySchema,
        response: {
          200: authTokensResponseSchema,
        },
      },
    },
    async (request) =>
      linkGoogleAccount({
        ...request.body,
        deviceInfo: request.body.deviceInfo ?? request.headers['user-agent']?.slice(0, 200),
      }),
  );

  typed.post(
    '/refresh',
    {
      // not an attack surface; a ceiling on a looping client. Every signed-in
      // tab refreshes on a timer and on focus, so a shared address sees a lot
      // of this from people doing nothing wrong.
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Rotate refresh token and issue a new access/refresh token pair',
        body: refreshBodySchema,
        response: {
          200: authTokensResponseSchema,
        },
      },
    },
    async (request) =>
      rotateRefreshToken(
        request.body.refreshToken,
        request.body.deviceInfo ?? request.headers['user-agent']?.slice(0, 200),
      ),
  );

  typed.post(
    '/logout',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Revoke refresh token (sign out)',
        body: logoutBodySchema,
        response: {
          200: z.object({ success: z.literal(true) }),
        },
      },
    },
    async (request) => {
      await revokeRefreshToken(request.body.refreshToken);
      return { success: true as const };
    },
  );

  typed.get(
    '/me',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Auth'],
        summary: 'Get authenticated user, profile, roles, permissions, and tier rank',
        security: [{ bearerAuth: [] }],
        response: {
          200: meResponseSchema,
        },
      },
    },
    async (request) => getMeProfile(request.authUser!.publicId),
  );

  typed.patch(
    '/me',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Auth'],
        summary: "Update the authenticated user's own profile",
        security: [{ bearerAuth: [] }],
        body: updateMeBodySchema,
        response: {
          200: meResponseSchema,
        },
      },
    },
    async (request) => updateMeProfile(request.authUser!.publicId, request.body),
  );

  typed.post(
    '/me/avatar-upload',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Auth'],
        summary: 'Generate a presigned S3 upload URL for the user profile picture',
        security: [{ bearerAuth: [] }],
        body: avatarUploadBodySchema,
        response: {
          201: z.object({
            uploadUrl: z.string().url(),
            objectKey: z.string(),
            expiresInSeconds: z.number().int(),
          }),
        },
      },
    },
    async (request, reply) => {
      const result = await createAvatarUploadUrl(request.authUser!.publicId, request.body);
      return reply.code(201).send(result);
    },
  );
}
