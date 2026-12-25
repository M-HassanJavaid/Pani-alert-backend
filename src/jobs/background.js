import { drainOutbox } from '../modules/email/outbox.js';
import { jobs } from './index.js';
import { runDueJobs } from './schedule.js';

const JOBS_MS = 30_000;

/**
 * Returns a function that sends queued email and runs due jobs. Calls that arrive while it works
 * share one extra round, so nothing queued in the meantime is missed.
 */
export function createBackground(provider, { jobList = jobs } = {}) {
  let running = null;
  let next = null;
  let lastJobs = -Infinity;

  const round = async () => {
    // Email first: someone may be waiting for a sign-in code.
    await drainOutbox(provider);
    if (Date.now() - lastJobs < JOBS_MS) return;
    lastJobs = Date.now();
    await runDueJobs(jobList);
    await drainOutbox(provider);
  };
  const run = () => {
    running = round().finally(() => {
      running = null;
    });
    return running;
  };
  return () => {
    if (!running) return run();
    next ??= running
      .catch(() => {})
      .then(() => {
        next = null;
        return run();
      });
    return next;
  };
}
