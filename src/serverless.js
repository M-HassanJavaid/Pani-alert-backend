import { once } from 'node:events';
import { createApp } from './app.js';
import { createBackground } from './jobs/background.js';
import { connectDb, ensureIndexes } from './lib/db.js';
import { settled } from './lib/later.js';
import { logger } from './lib/logger.js';
import { createProvider } from './modules/email/providers.js';

/**
 * For hosts that run the API only while a request is open, with no separate worker. Queued email
 * and due jobs are handled right after each response instead.
 */
export async function start() {
  await connectDb();
  const background = createBackground(createProvider());
  let indexes;
  return {
    app: createApp(),
    /** Resolves when the work that follows this response is finished. */
    async afterRequest(res) {
      await once(res, 'close');
      try {
        indexes ??= ensureIndexes();
        await Promise.all([indexes, settled().then(background)]);
      } catch (err) {
        indexes = undefined;
        logger.error({ err }, 'work after the request failed');
      }
    },
  };
}
