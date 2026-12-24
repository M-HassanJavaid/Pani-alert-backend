import { now } from '../lib/clock.js';
import { logger } from '../lib/logger.js';
import { JobRun } from '../models/system.js';
import { MINUTE_MS, localDayKey, localMinutes } from '../shared/index.js';

const LEASE_MS = 5 * MINUTE_MS;
const MAX_TRIES = 3;
/** A daily job missed by more than this is skipped until tomorrow; a stale forecast helps nobody. */
const CATCH_UP_MINUTES = 120;

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/**
 * The run a job is due for right now, or null.
 * @param {{ name: string, everyMinutes?: number, dailyAt?: string }} job `dailyAt` is Karachi time
 */
export function dueSlot(job, time) {
  if (job.everyMinutes)
    return `${job.name}:${Math.floor(time.getTime() / (job.everyMinutes * MINUTE_MS))}`;
  const late = localMinutes(time) - toMinutes(job.dailyAt);
  return late >= 0 && late <= CATCH_UP_MINUTES ? `${job.name}:${localDayKey(time)}` : null;
}

/** Takes the slot for this process. The unique `_id` means only one worker can win it. */
async function claim(slot, name, time) {
  const lease = new Date(time.getTime() + LEASE_MS);
  try {
    await JobRun.create({ _id: slot, job: name, status: 'running', tries: 1, leaseUntil: lease });
    return true;
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  const retry = await JobRun.updateOne(
    {
      _id: slot,
      tries: { $lt: MAX_TRIES },
      $or: [{ status: 'failed' }, { status: 'running', leaseUntil: { $lte: time } }],
    },
    { $set: { status: 'running', leaseUntil: lease }, $inc: { tries: 1 } },
  );
  return retry.modifiedCount === 1;
}

/** Runs every job that is due and has not run yet for its slot. */
export async function runDueJobs(jobs) {
  for (const job of jobs) {
    const time = now();
    const slot = dueSlot(job, time);
    if (!slot || !(await claim(slot, job.name, time))) continue;
    try {
      const result = await job.run(time);
      await JobRun.updateOne({ _id: slot }, { status: 'done' });
      if (result) logger.info({ job: job.name, result }, 'job done');
    } catch (err) {
      logger.error({ err, job: job.name }, 'job failed');
      await JobRun.updateOne({ _id: slot }, { status: 'failed', error: err.message });
    }
  }
}
