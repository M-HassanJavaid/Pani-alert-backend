import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDb, disconnectDb, ensureIndexes } from './lib/db.js';
import { settled } from './lib/later.js';
import { startLive, stopLive } from './lib/live.js';
import { logger } from './lib/logger.js';
import { runUntilStopped } from './lib/process.js';

await connectDb();
await ensureIndexes();
startLive();
const server = createApp().listen(env.PORT, (err) => {
  if (err) throw err;
  logger.info({ port: env.PORT }, 'API ready');
});
runUntilStopped(async () => {
  server.close();
  server.closeAllConnections();
  await stopLive();
  await settled();
  await disconnectDb();
});
