import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, beforeEach, inject } from 'vitest';
import { setClock } from '../src/lib/clock.js';
import { connectDb, disconnectDb, ensureIndexes } from '../src/lib/db.js';
import { settled } from '../src/lib/later.js';

let ready = false;

/** Call at the top of a test file that needs the database. */
export function useDatabase() {
  beforeEach(async () => {
    if (!ready) {
      await connectDb(inject('mongoUri'), `t_${randomUUID().slice(0, 8)}`);
      await ensureIndexes();
      ready = true;
    }
    await settled();
    await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
    // Wednesday 11:00 in Karachi: outside quiet hours, with windows left today.
    setClock(new Date('2027-01-06T06:00:00Z'));
  });
  afterAll(async () => {
    await settled();
    setClock(null);
    if (ready) {
      await mongoose.connection.dropDatabase();
      await disconnectDb();
    }
  });
}
