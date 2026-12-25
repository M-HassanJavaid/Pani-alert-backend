import { now } from '../../lib/clock.js';
import { AppError } from '../../lib/errors.js';
import { Order, Pool } from '../../models/orders.js';
import { roomFilter } from '../../rules/pool.js';
import { repriceShares, splitDelivery } from '../../rules/pricing.js';
import { ACTIVE_ORDER_STATUSES } from '../../shared/index.js';

export const activeMembers = (poolId, session) =>
  Order.find({ poolId, status: { $in: ACTIVE_ORDER_STATUSES } })
    .sort({ _id: 1 })
    .session(session ?? null)
    .lean();

/** The nearest open trip with room, for the same owner and window (spec 11.5). */
export async function findPool({ ownerId, windowStart, location, gallons, radiusM }, session) {
  const [pool] = await Pool.aggregate([
    {
      $geoNear: {
        near: location,
        key: 'anchorLocation',
        distanceField: 'distanceM',
        maxDistance: radiusM,
        query: {
          ownerId,
          windowStart,
          status: 'open',
          private: false,
          cutoffAt: { $gt: now() },
          ...roomFilter(gallons),
        },
      },
    },
    { $limit: 1 },
  ]).session(session ?? null);
  return pool ?? null;
}

/** Reserves space in one atomic step, so two neighbours can never overfill a tanker. */
export async function reserveSpace(poolId, gallons, session) {
  const time = now();
  const pool = await Pool.findOneAndUpdate(
    {
      _id: poolId,
      status: 'open',
      private: false,
      cutoffAt: { $gt: time },
      ...roomFilter(gallons),
    },
    { $inc: { filledGallons: gallons } },
    { returnDocument: 'after', session },
  ).lean();
  if (!pool) {
    const current = await Pool.findById(poolId).session(session).lean();
    const open = current?.status === 'open' && !current.private && current.cutoffAt > time;
    if (open) throw new AppError('ORDER_POOL_FULL', 'That trip is full.');
    throw new AppError('ORDER_POOL_CLOSED', 'That trip is no longer taking orders.');
  }
  if (pool.filledGallons >= pool.capacityGallons) {
    await Pool.updateOne({ _id: poolId }, { status: 'locked', lockedAt: time }, { session });
    pool.status = 'locked';
  }
  return pool;
}

/**
 * Lowers members' delivery shares after the pool grew.
 * @returns {Promise<{ order: any, total: number }[]>} the orders whose total went down
 */
export async function repricePool(pool, session) {
  const members = await activeMembers(pool._id, session);
  const shares = repriceShares(
    pool.deliveryCharge,
    members.map((o) => ({ gallons: o.gallons, share: o.deliveryShare })),
  );
  const changed = members
    .map((order, i) => ({ order, share: shares[i], total: order.quote.subtotal + shares[i] }))
    .filter(({ order, share }) => share !== order.deliveryShare);
  if (changed.length)
    await Order.bulkWrite(
      changed.map(({ order, share, total }) => ({
        updateOne: { filter: { _id: order._id }, update: { deliveryShare: share, total } },
      })),
      { session },
    );
  return changed;
}

/** Gives an order's space back. A pool nobody is left in is cancelled. */
export async function leavePool(order, session) {
  const pool = await Pool.findOneAndUpdate(
    { _id: order.poolId },
    { $inc: { filledGallons: -order.gallons } },
    { returnDocument: 'after', session },
  ).lean();
  if (pool.filledGallons <= 0 && ['open', 'locked'].includes(pool.status))
    await Pool.updateOne({ _id: pool._id }, { status: 'cancelled' }, { session });
  return pool;
}

/** Delivery share a new order would pay next to the homes already in the pool. */
export const shareFor = (pool, members, gallons) =>
  splitDelivery(pool.deliveryCharge, [...members.map((m) => m.gallons), gallons]).at(-1);
