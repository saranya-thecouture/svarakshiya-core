import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from './config/env.js';
import { db } from './db/index.js';
import { AppError } from './lib/errors.js';
import { apiPermissionGuard } from './lib/rbac.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { attachmentsRoutes } from './modules/attachments/attachments.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { communityRoutes } from './modules/community/community.routes.js';
import { adminConfigRoutes } from './modules/config/admin-config.routes.js';
import { configRoutes } from './modules/config/config.routes.js';
import { coursesRoutes } from './modules/courses/courses.routes.js';
import { messagesRoutes } from './modules/messages/messages.routes.js';
import { notificationsRoutes } from './modules/notifications/notifications.routes.js';
import {
  adminWorkshopsRoutes,
  programInterestRoutes,
  workshopsRoutes,
} from './modules/workshops/workshops.routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'production' ? 'info' : 'debug',
    },
    // Without this every request behind nginx reports 127.0.0.1, so per-IP
    // rate limiting would put the whole internet in one bucket. See
    // TRUST_PROXY in config/env.ts for why it is not simply `true`.
    trustProxy: env.TRUST_PROXY === 'false' ? false : env.TRUST_PROXY,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      });
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: error.validation,
        },
      });
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
    ) {
      const fastifyErr = error as { statusCode: number; code?: string; message: string };
      if (fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
        return reply.status(fastifyErr.statusCode).send({
          error: {
            code: fastifyErr.code ?? 'BAD_REQUEST',
            message: fastifyErr.message,
          },
        });
      }
    }

    app.log.error(error);
    const fallbackMessage = error instanceof Error ? error.message : 'Internal server error';
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: env.NODE_ENV === 'production' ? 'Internal server error' : fallbackMessage,
      },
    });
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((origin) => origin.trim()),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  });

  await app.register(helmet);

  /**
   * A ceiling on every route, with far tighter per-route limits on the auth
   * endpoints (see auth.routes.ts). This one is deliberately loose: it is a
   * backstop against a runaway client, not the brute-force defence.
   *
   * The store is in-memory, so the count is per process. That is accurate
   * today — one PM2 process per environment — but a second instance would
   * double every limit. Move to a shared store before scaling out.
   */
  await app.register(rateLimit, {
    global: true,
    // Per IP, and a whole cohort can share one: college wifi, an office, or
    // any Indian mobile carrier doing CGNAT. 300/min is roughly ten page
    // loads for thirty learners behind one address, so it would throttle a
    // classroom long before it inconvenienced an attacker. This is a flood
    // ceiling, not the abuse defence — the auth routes and the per-account
    // lockout do that work.
    max: 1200,
    timeWindow: '1 minute',
    // Health checks come from the box itself and must never be throttled.
    allowList: (request) => request.url === '/health',
    errorResponseBuilder: (_request, context) => {
      const seconds = Math.ceil(context.ttl / 1000);
      return new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds}s.`, {
        retryAfterSeconds: seconds,
      });
    },
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'SVARAKSHIYA Core API',
        version: '0.1.0',
        description: 'LMS & Dynamic Community Platform API',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  if (!process.env.VERCEL) {
    const { default: swaggerUi } = await import('@fastify/swagger-ui');
    await app.register(swaggerUi, {
      routePrefix: '/docs',
    });
  }

  app.addHook('preHandler', apiPermissionGuard);

  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/openapi.json',
    {
      schema: {
        hide: true,
      },
    },
    async () => app.swagger(),
  );

  typedApp.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Health check (API + PostgreSQL)',
        response: {
          200: z.object({
            status: z.literal('ok'),
            db: z.literal('connected'),
            timestamp: z.string(),
          }),
        },
      },
    },
    async () => {
      await db.execute(sql`SELECT 1`);
      return {
        status: 'ok' as const,
        db: 'connected' as const,
        timestamp: new Date().toISOString(),
      };
    },
  );

  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(configRoutes, { prefix: '/api/v1/config' });
  await app.register(coursesRoutes, { prefix: '/api/v1/courses' });
  await app.register(communityRoutes, { prefix: '/api/v1/community' });
  await app.register(attachmentsRoutes, { prefix: '/api/v1/attachments' });
  await app.register(messagesRoutes, { prefix: '/api/v1/messages' });
  await app.register(notificationsRoutes, { prefix: '/api/v1/notifications' });
  await app.register(adminRoutes, { prefix: '/api/v1/admin' });
  await app.register(adminConfigRoutes, { prefix: '/api/v1/admin' });
  await app.register(workshopsRoutes, { prefix: '/api/v1/public/workshops' });
  await app.register(programInterestRoutes, { prefix: '/api/v1/public/workshops' });
  await app.register(adminWorkshopsRoutes, { prefix: '/api/v1/admin/workshops' });

  return app;
}
