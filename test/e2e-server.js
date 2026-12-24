/**
 * The API for the website's end-to-end tests (`npm run e2e` in frontend). It uses an in-memory
 * database with the demo data, keeps every email so a test can open its links, and adds a few
 * /test routes. None of this is part of the real server.
 */
const secret = (name) => `e2e-only-${name}`.padEnd(40, 'x');
Object.assign(process.env, {
  NODE_ENV: 'test',
  TEST_LOG_LEVEL: 'warn',
  MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_ACCESS_SECRET: secret('access'),
  JWT_REFRESH_SECRET: secret('refresh'),
  CODE_SECRET: secret('code'),
  APP_URL: process.env.APP_URL ?? 'http://localhost:4173',
});
const PORT = Number(process.env.PORT ?? 4100);

// Imported after the settings above, which these modules read when they load.
const { default: express } = await import('express');
const { MongoMemoryReplSet } = await import('mongodb-memory-server');
const { createApp } = await import('../src/app.js');
const { jobs } = await import('../src/jobs/index.js');
const { now, setClock } = await import('../src/lib/clock.js');
const { connectDb, ensureIndexes } = await import('../src/lib/db.js');
const { startLive } = await import('../src/lib/live.js');
const { drainOutbox } = await import('../src/modules/email/outbox.js');
const { buildDemo } = await import('../src/seed/demo.js');
const { DAY_MS, atLocalHour } = await import('../src/shared/index.js');

const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await connectDb(replSet.getUri(), 'paani_e2e');
await ensureIndexes();
// Tomorrow at 11 am in Karachi: outside quiet hours, whatever the time is now.
setClock(atLocalHour(new Date(Date.now() + DAY_MS), 11));
await buildDemo();
startLive();

const sent = [];
const mailbox = {
  send: async (to, { subject, text }) => {
    sent.push({ to, subject, text });
    return { providerId: `e2e-${sent.length}` };
  },
};
const pump = async () => {
  await drainOutbox(mailbox);
  setTimeout(pump, 200);
};
pump();

const app = express();
app.get('/test/emails', (req, res) => res.json(sent.filter((m) => m.to === req.query.to)));
app.post('/test/jobs/:name', async (req, res) => {
  await jobs.find((j) => j.name === req.params.name).run(now());
  res.json({ done: true });
});
app.use(createApp());
app.listen(PORT);

const stop = async () => {
  await replSet.stop();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
