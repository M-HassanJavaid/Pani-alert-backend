import { MINUTE_MS, POOL_MAX_ORDER_GALLONS } from '../shared/index.js';
import { nextAllowed } from './quietHours.js';

export const canJoinPools = (gallons) => gallons <= POOL_MAX_ORDER_GALLONS;
export const hasRoom = (pool, gallons) => pool.filledGallons + gallons <= pool.capacityGallons;

/** MongoDB condition for the same check, used in the atomic update that reserves space. */
export const roomFilter = (gallons) => ({
  $expr: { $lte: [{ $add: ['$filledGallons', gallons] }, '$capacityGallons'] },
});

export const cutoffFor = (windowStart, cutoffMinutes) =>
  new Date(windowStart.getTime() - cutoffMinutes * MINUTE_MS);

/**
 * Whether a new shared trip makes sense: neighbours must hear about it before it closes, and no
 * alert goes out during quiet hours.
 */
export const canStartPool = (cutoffAt, now, quiet) => nextAllowed(now, quiet) < cutoffAt;

export const isJoinable = (pool, gallons, now) =>
  pool.status === 'open' &&
  !pool.private &&
  pool.cutoffAt > now &&
  canJoinPools(gallons) &&
  hasRoom(pool, gallons);

/**
 * When an unanswered request expires: the response time after the pool stopped taking orders,
 * counted from the end of quiet hours, and never later than the delivery window.
 */
export function ownerDeadline({ lockedAt, windowStart }, timeoutMinutes, quiet) {
  const deadline = nextAllowed(lockedAt, quiet).getTime() + timeoutMinutes * MINUTE_MS;
  return new Date(Math.min(deadline, windowStart.getTime()));
}
