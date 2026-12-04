import { buildApp } from '../dist/app.js';

const appPromise = buildApp().then(async (app) => {
  await app.ready();
  return app;
});

export default async function handler(req, res) {
  const app = await appPromise;
  app.server.emit('request', req, res);
}
