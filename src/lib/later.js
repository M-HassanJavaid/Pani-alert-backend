import { logger } from './logger.js';

const pending = new Set();

/**
 * Starts work the person does not need to wait for, such as telling neighbours. A failure is only
 * logged, so use it for work that a job repeats or that is safe to lose.
 */
export function later(what, work) {
  const run = Promise.resolve()
    .then(work)
    .catch((err) => logger.error({ err, what }, 'background step failed'))
    .finally(() => pending.delete(run));
  pending.add(run);
}

/** Resolves once everything started with `later` has finished. */
export async function settled() {
  while (pending.size) await Promise.all(pending);
}
