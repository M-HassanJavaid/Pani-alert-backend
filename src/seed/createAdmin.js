import { connectDb, disconnectDb, ensureIndexes } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { User } from '../models/people.js';
import { email as emailField } from '../shared/index.js';

/** `npm run create-admin -- you@mail.com`. Only for an address that has no account yet. */
const email = emailField.safeParse(process.argv[2]);
if (!email.success) {
  logger.error('Usage: npm run create-admin -- you@mail.com');
  process.exitCode = 1;
} else {
  try {
    await connectDb();
    await ensureIndexes();
    await User.create({ email: email.data, role: 'admin' });
    logger.info('admin created');
  } catch (err) {
    logger.error(
      { name: err.name },
      err.code === 11000 ? 'That address already has an account.' : err.message,
    );
    process.exitCode = 1;
  } finally {
    await disconnectDb();
  }
}
