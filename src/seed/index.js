import mongoose from 'mongoose';
import { env, isProduction } from '../config/env.js';
import { connectDb, disconnectDb, ensureIndexes } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { User } from '../models/people.js';
import { buildDemo } from './demo.js';

const print = (line = '') => process.stdout.write(`${line}\n`);

/** `npm run seed`: replaces the demo data. It never touches a database that holds real people. */
async function seed() {
  if (isProduction) throw new Error('Demo data cannot be loaded in production.');
  await connectDb();
  const real = await User.countDocuments({ email: { $not: /@example\.com$/ } });
  if (real)
    throw new Error(
      `The database "${env.MONGODB_DB}" has ${real} account(s) that are not demo accounts, so nothing was changed. Set MONGODB_DB to another name to load the demo.`,
    );
  await ensureIndexes();
  await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
  const demo = await buildDemo();
  print();
  print(
    `Demo data is in "${env.MONGODB_DB}": ${demo.homes} homes, ${demo.finishedTrips} finished trips, ${demo.openOrders} open orders.`,
  );
  print('Sign in with any of these and the code 123456:');
  for (const [who, email] of demo.logins) print(`  ${email.padEnd(26)} ${who}`);
}

try {
  await seed();
} catch (err) {
  // The message only: a driver error object can hold the database address.
  logger.error({ name: err.name }, err.message);
  process.exitCode = 1;
} finally {
  await disconnectDb();
}
