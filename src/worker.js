import { createWorker } from './jobs/worker.js';
import { connectDb, disconnectDb, ensureIndexes } from './lib/db.js';
import { runUntilStopped } from './lib/process.js';

await connectDb();
await ensureIndexes();
const worker = createWorker();
worker.start();
runUntilStopped(async () => {
  await worker.stop();
  await disconnectDb();
});
