import dns from 'node:dns';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from './logger.js';

mongoose.set('strictQuery', true);
// Node on Windows sometimes picks 127.0.0.1 for DNS, which breaks mongodb+srv:// addresses.
if (env.DNS_SERVERS) dns.setServers(env.DNS_SERVERS.split(',').map((s) => s.trim()));

export async function connectDb(uri = env.MONGODB_URI, dbName = env.MONGODB_DB) {
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000, autoIndex: false });
  logger.info({ dbName }, 'database connected');
}

/** Builds every index. Called once at start-up, before traffic. */
export const ensureIndexes = () =>
  Promise.all(
    Object.values(mongoose.models).map((m) => m.createCollection().then(() => m.createIndexes())),
  );

export const disconnectDb = () => mongoose.disconnect();
export const isDbReady = () => mongoose.connection.readyState === 1;

/**
 * Runs `work` in a transaction, retrying on write conflicts. Callbacks given to `tx.after` run
 * only once the commit has succeeded.
 * @template T
 * @param {(tx: { session: import('mongoose').ClientSession, after: (fn: () => unknown) => void }) => Promise<T>} work
 * @returns {Promise<T>}
 */
export async function transact(work) {
  const session = await mongoose.startSession();
  let callbacks = [];
  let result;
  try {
    await session.withTransaction(async () => {
      callbacks = [];
      result = await work({ session, after: (fn) => callbacks.push(fn) });
    });
  } finally {
    await session.endSession();
  }
  for (const fn of callbacks) {
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, 'after-commit step failed');
    }
  }
  return result;
}
