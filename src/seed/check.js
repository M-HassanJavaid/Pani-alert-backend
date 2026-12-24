import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { connectDb, disconnectDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';

/** Read-only look at the configured cluster: `npm run db:check`. */
try {
  await connectDb();
  const admin = mongoose.connection.db.admin();
  const { databases } = await admin.listDatabases();
  const hello = await admin.command({ hello: 1 });
  const collections = await mongoose.connection.db.listCollections().toArray();
  logger.info(
    {
      replicaSet: Boolean(hello.setName),
      databasesOnCluster: databases.map((d) => d.name),
      usingDatabase: env.MONGODB_DB,
      collectionsThere: collections.map((c) => c.name),
    },
    'connection works',
  );
} catch (err) {
  // The name and code only: driver messages can include the address.
  logger.error({ name: err.name, code: err.code ?? err.cause?.code }, 'could not connect');
  process.exitCode = 1;
} finally {
  await disconnectDb();
}
