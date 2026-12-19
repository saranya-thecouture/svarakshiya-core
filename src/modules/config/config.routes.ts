import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getRuntimeConfig } from './config.service.js';

export async function configRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/',
    {
      schema: {
        tags: ['Config'],
        summary: 'Get public runtime feature flags and application preferences',
        response: {
          200: z.object({
            flags: z.record(z.string(), z.unknown()),
            preferences: z.record(z.string(), z.unknown()),
          }),
        },
      },
    },
    async () => {
      return getRuntimeConfig();
    },
  );
}
