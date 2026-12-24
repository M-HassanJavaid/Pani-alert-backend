import { MongoMemoryReplSet } from 'mongodb-memory-server';

/** One in-memory replica set for the whole run; each test file gets its own database. */
export default async function setup(project) {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  project.provide('mongoUri', replSet.getUri());
  return () => replSet.stop();
}
