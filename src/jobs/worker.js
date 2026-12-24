import { logger } from '../lib/logger.js';
import { drainOutbox } from '../modules/email/outbox.js';
import { createProvider } from '../modules/email/providers.js';
import { jobs } from './index.js';
import { runDueJobs } from './schedule.js';

const OUTBOX_MS = 1000;
const JOBS_MS = 10_000;

/** Repeats `task`, waiting `ms` after each run finishes, so runs never overlap. */
function loop(name, ms, task) {
  let stopped = false;
  let timer;
  let wake = () => {};
  const done = (async () => {
    while (!stopped) {
      try {
        await task();
      } catch (err) {
        logger.error({ err }, `${name} loop failed, will retry`);
      }
      if (stopped) break;
      await new Promise((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, ms);
      });
    }
  })();
  return () => {
    stopped = true;
    clearTimeout(timer);
    wake();
    return done;
  };
}

/** Sends the email outbox and runs scheduled jobs. Safe to run more than one copy. */
export function createWorker({ provider = createProvider() } = {}) {
  let stops = [];
  return {
    start() {
      stops = [
        loop('outbox', OUTBOX_MS, () => drainOutbox(provider)),
        loop('jobs', JOBS_MS, () => runDueJobs(jobs)),
      ];
      logger.info('worker ready');
    },
    stop: () => Promise.all(stops.map((stop) => stop())),
  };
}
