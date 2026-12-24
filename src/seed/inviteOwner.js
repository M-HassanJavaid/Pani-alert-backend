import { connectDb, disconnectDb, ensureIndexes } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { inviteOwner } from '../modules/owners/owners.service.js';
import { ownerInviteSchema } from '../shared/index.js';

/** `npm run invite-owner -- owner@mail.com "Business name"`. The worker sends the email. */
const [email, businessName] = process.argv.slice(2);
const input = ownerInviteSchema.safeParse({ email, businessName });
if (!input.success) {
  logger.error('Usage: npm run invite-owner -- owner@mail.com "Business name"');
  process.exitCode = 1;
} else {
  try {
    await connectDb();
    await ensureIndexes();
    await inviteOwner(input.data);
    logger.info('owner invited');
  } catch (err) {
    logger.error({ name: err.name }, err.message);
    process.exitCode = 1;
  } finally {
    await disconnectDb();
  }
}
