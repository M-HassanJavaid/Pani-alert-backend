import { logger } from './logger.js';

/** Closes things in order on Ctrl+C or a deploy, and never leaves a rejection unnoticed. */
export function runUntilStopped(close) {
  let stopping = false;
  const stop = async (code) => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(code), 10_000).unref();
    try {
      await close();
    } finally {
      process.exit(code);
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));
  process.on('unhandledRejection', (err) => {
    logger.fatal({ err }, 'unhandled rejection');
    stop(1);
  });
}
