import { RateCounter } from '../models/system.js';
import { AppError } from './errors.js';
import { now } from './clock.js';

/**
 * Counts one hit in a fixed window stored in MongoDB, so limits hold across processes.
 * @throws {AppError} RATE_LIMITED once `max` is passed
 */
export async function hitLimit(key, max, windowMs, message) {
  const time = now().getTime();
  const slot = Math.floor(time / windowMs);
  const resetAt = new Date((slot + 1) * windowMs);
  const { count } = await RateCounter.findOneAndUpdate(
    { _id: `${key}:${slot}` },
    { $inc: { count: 1 }, $setOnInsert: { expiresAt: resetAt } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  if (count > max) {
    throw new AppError('RATE_LIMITED', message ?? 'Too many requests. Please wait and try again.', {
      retryAt: resetAt.toISOString(),
    });
  }
}

const windows = new Map();
/** Cheap in-process limit for ordinary traffic: `max` requests per minute per key. */
export function hitLocalLimit(key, max) {
  const minute = Math.floor(Date.now() / 60_000);
  if (windows.get('minute') !== minute) {
    windows.clear();
    windows.set('minute', minute);
  }
  const count = (windows.get(key) ?? 0) + 1;
  windows.set(key, count);
  if (count > max) {
    throw new AppError('RATE_LIMITED', 'Too many requests. Please wait a minute and try again.', {
      retryAt: new Date((minute + 1) * 60_000).toISOString(),
    });
  }
}
