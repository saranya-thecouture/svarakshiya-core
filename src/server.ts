import { env } from './config/env.js';
import { pool } from './db/index.js';
import { ensureBucketExists } from './lib/s3.js';
import { buildApp } from './app.js';
import { startWorkshopReconciliationJob } from './modules/workshops/workshops.routes.js';

async function start(): Promise<void> {
  await ensureBucketExists();

  const app = await buildApp();
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  const stopReconciliation = startWorkshopReconciliationJob(app.log);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`Received ${signal}, shutting down gracefully...`);
    stopReconciliation();
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

start().catch((error) => {
  console.error('Failed to start svarakshiya-core:', error);
  process.exit(1);
});
