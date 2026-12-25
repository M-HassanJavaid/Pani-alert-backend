import { env } from '../../config/env.js';
import { now } from '../../lib/clock.js';
import { deliveryCodeFor, hashDeliveryCode, safeEqual } from '../../lib/crypto.js';
import { transact } from '../../lib/db.js';
import { AppError, notFound } from '../../lib/errors.js';
import { publish } from '../../lib/live.js';
import { track } from '../../lib/logger.js';
import { getSettings } from '../../lib/settings.js';
import { Dispute, Order, Pool, Trip, TripStop } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { nearestNeighbourRoute } from '../../rules/geo.js';
import { ownerDeadline } from '../../rules/pool.js';
import { MAX_CODE_ATTEMPTS, formatGallons, formatHome, formatWindow } from '../../shared/index.js';
import { publishPool } from '../orders/orders.service.js';
import { orderRefs, orderVars, orderChannel } from '../orders/messages.js';
import { activeTanker } from '../owners/owners.service.js';
import { enqueueEmail } from '../email/outbox.js';
import { rebuildHomeStats, rebuildReliability } from '../stats/stats.service.js';
import { notify } from '../system/audit.js';

export const FINISHED_STOPS = ['delivered', 'skipped', 'failed_code'];
const stamp = (status, by) => ({ status, at: now(), by });

/** Orders with their home, customer and phone, in the order they were placed. */
export const withPeople = (query) =>
  query
    .sort({ _id: 1 })
    .populate([
      { path: 'homeId', populate: 'areaId' },
      { path: 'customerId', populate: 'userId' },
    ])
    .lean();

const personOf = (order) => order.customerId.userId;

const emailCustomer = (order, template, vars, session) =>
  enqueueEmail(
    {
      to: personOf(order).email,
      userId: personOf(order)._id,
      purpose: 'order_update',
      template,
      vars,
      dedupeKey: `order:${order._id}:${template}`,
      refs: { ...orderRefs(order), homeId: order.homeId._id },
    },
    session,
  );

export async function ownPool(owner, poolId) {
  const pool = await Pool.findOne({ _id: poolId, ownerId: owner._id }).lean();
  if (!pool) throw notFound('That request');
  return pool;
}

export async function acceptPool(owner, poolId, { acceptBelowMinimum, acceptSameWindow }) {
  const seen = await ownPool(owner, poolId);
  if (seen.filledGallons < owner.minTripGallons && !acceptBelowMinimum) {
    throw new AppError('TRIP_BELOW_MINIMUM', 'Below your smallest trip size. Accept anyway?', {
      gallons: seen.filledGallons,
      minimum: owner.minTripGallons,
    });
  }
  const { windowStart, windowEnd } = seen;
  const clash = { ownerId: owner._id, windowStart, status: { $in: ['scheduled', 'in_progress'] } };
  if (!acceptSameWindow && (await Trip.exists(clash)))
    throw new AppError(
      'TRIP_SAME_WINDOW',
      `You already have a trip for ${formatWindow(windowStart, windowEnd)}. Accept this one too?`,
    );
  const trip = await transact(async ({ session }) => {
    const pool = await Pool.findOneAndUpdate(
      {
        _id: poolId,
        ownerId: owner._id,
        status: { $in: ['open', 'locked'] },
        windowEnd: { $gt: now() },
      },
      { status: 'accepted' },
      { returnDocument: 'after', session },
    ).lean();
    if (!pool)
      throw new AppError('POOL_NOT_OPEN', 'This request has already been answered or has expired.');
    const orders = await withPeople(Order.find({ poolId, status: 'requested' }).session(session));
    const tanker = await activeTanker(owner._id, session);
    const start = tanker.waterSourceLocation ?? pool.anchorLocation;
    const route = nearestNeighbourRoute(
      start.coordinates,
      orders.map((order) => ({ order, coordinates: order.homeId.location.coordinates })),
    );
    const [created] = await Trip.create(
      [
        {
          ownerId: owner._id,
          tankerId: tanker._id,
          poolId,
          driverUserId: owner.userId,
          windowStart: pool.windowStart,
          windowEnd: pool.windowEnd,
          totalGallons: pool.filledGallons,
        },
      ],
      { session },
    );
    await TripStop.insertMany(
      route.map(({ order, distanceM }, i) => ({
        tripId: created._id,
        orderId: order._id,
        sequence: i + 1,
        gallons: order.gallons,
        cashDue: order.total,
        distanceM,
      })),
      { session },
    );
    await Pool.updateOne({ _id: poolId }, { tripId: created._id }, { session });
    await Order.updateMany(
      { poolId, status: 'requested' },
      { status: 'accepted', $push: { timeline: stamp('accepted', 'owner') } },
      { session },
    );
    for (const order of orders) {
      const vars = {
        ...orderVars(order),
        owner: owner.businessName,
        code: deliveryCodeFor(order._id),
      };
      await emailCustomer(order, 'order_accepted', vars, session);
    }
    return created.toObject();
  });
  track('owner_accepted', { poolId, tripId: trip._id });
  await notify(
    owner.userId,
    'accepted',
    'Trip accepted',
    `${formatGallons(trip.totalGallons)}, ${formatWindow(trip.windowStart, trip.windowEnd)}`,
    '/o/trip',
  );
  await publishPool({ ...seen, status: 'accepted' });
  return trip;
}

/** Ends an unanswered or declined request and tells every home in it. */
async function closePool(pool, { poolStatus, reason, by }) {
  const done = await transact(async ({ session }) => {
    const closed = await Pool.updateOne(
      { _id: pool._id, status: { $in: ['open', 'locked'] } },
      { status: poolStatus },
      { session },
    );
    if (!closed.modifiedCount) return false;
    const orders = await withPeople(
      Order.find({ poolId: pool._id, status: 'requested' }).session(session),
    );
    await Order.updateMany(
      { poolId: pool._id, status: 'requested' },
      { status: poolStatus, declineReason: reason, $push: { timeline: stamp(poolStatus, by) } },
      { session },
    );
    for (const order of orders) await emailCustomer(order, 'order_declined', {}, session);
    return true;
  });
  if (done) await publishPool(pool);
  return done;
}

export async function declinePool(owner, poolId, reason) {
  const pool = await ownPool(owner, poolId);
  if (!(await closePool(pool, { poolStatus: 'declined', reason, by: 'owner' })))
    throw new AppError('POOL_NOT_OPEN', 'This request has already been answered or has expired.');
  track('owner_declined', { poolId });
}

/** Job: stops pools taking orders once their cutoff has passed. */
export async function lockPoolsAtCutoff(time) {
  const due = await Pool.find({ status: 'open', cutoffAt: { $lte: time } }).lean();
  for (const pool of due) {
    await Pool.updateOne(
      { _id: pool._id, status: 'open' },
      { status: 'locked', lockedAt: pool.cutoffAt },
    );
    await publishPool(pool);
  }
  return due.length;
}

/** Job: expires requests the owner did not answer in time. */
export async function expireUnanswered(time) {
  const { ownerTimeoutMinutes, quietHours } = await getSettings();
  const waiting = await Pool.find({ status: 'locked' }).lean();
  let expired = 0;
  for (const pool of waiting) {
    if (ownerDeadline(pool, ownerTimeoutMinutes, quietHours) > time) continue;
    if (
      !(await closePool(pool, {
        poolStatus: 'expired',
        reason: 'No response from the owner',
        by: 'system',
      }))
    )
      continue;
    expired += 1;
    const owner = await Owner.findById(pool.ownerId).lean();
    await notify(
      owner.userId,
      'expired',
      'A request expired',
      'It was not answered in time. This lowers your reliability score.',
      '/o/requests',
    );
    await rebuildReliability(pool.ownerId);
  }
  return expired;
}

export async function ownTrip(owner, tripId, session) {
  const trip = await Trip.findOne({ _id: tripId, ownerId: owner._id })
    .session(session ?? null)
    .lean();
  if (!trip) throw notFound('That trip');
  return trip;
}

async function publishTrip(trip) {
  await publishPool({ _id: trip.poolId, ownerId: trip.ownerId });
}

export async function startTrip(owner, tripId) {
  const trip = await ownTrip(owner, tripId);
  const inProgress = () =>
    new AppError('TRIP_IN_PROGRESS', 'Finish the trip you are on before starting another.');
  try {
    await transact(async ({ session }) => {
      const started = await Trip.updateOne(
        { _id: tripId, status: 'scheduled' },
        { status: 'in_progress', startedAt: now() },
        { session },
      );
      if (!started.modifiedCount)
        throw new AppError('TRIP_NOT_SCHEDULED', 'This trip has already started or ended.');
      await Order.updateMany(
        { poolId: trip.poolId, status: 'accepted' },
        { status: 'en_route', $push: { timeline: stamp('en_route', 'owner') } },
        { session },
      );
    });
  } catch (err) {
    // The unique index allows one trip in progress per owner.
    if (err.code === 11000) throw inProgress();
    throw err;
  }
  await publishTrip(trip);
}

/** The stop the driver is on. Stops are done strictly in order. */
async function currentStop(owner, tripId, stopId) {
  const trip = await ownTrip(owner, tripId);
  if (trip.status !== 'in_progress')
    throw new AppError('TRIP_NOT_STARTED', 'Start the trip first.');
  const stop = await TripStop.findOne({ _id: stopId, tripId }).lean();
  if (!stop) throw notFound('That stop');
  if (stop.status === 'failed_code') throw stopLocked();
  const current = await TripStop.findOne({ tripId, status: { $nin: FINISHED_STOPS } })
    .sort({ sequence: 1 })
    .lean();
  if (!current || !current._id.equals(stop._id))
    throw new AppError('TRIP_STOP_ORDER', 'That is not the current stop.');
  return { trip, stop };
}

const stopLocked = () =>
  new AppError(
    'TRIP_STOP_LOCKED',
    `Too many wrong codes. This stop is locked. Call support on ${env.SUPPORT_PHONE}.`,
    {
      supportPhone: env.SUPPORT_PHONE,
    },
  );

async function advance(owner, tripId, stopId, from, update) {
  const { trip, stop } = await currentStop(owner, tripId, stopId);
  const moved = await TripStop.updateOne({ _id: stop._id, status: from }, update);
  if (!moved.modifiedCount)
    throw new AppError('TRIP_STOP_ORDER', 'This stop has already moved on.');
  await publishTrip(trip);
}

export const arriveAtStop = (owner, tripId, stopId) =>
  advance(owner, tripId, stopId, 'pending', { status: 'arrived', arrivedAt: now() });
export const startFilling = (owner, tripId, stopId) =>
  advance(owner, tripId, stopId, 'arrived', { status: 'filling', fillingAt: now() });

/** Completes the trip once every stop is finished, and adds up what was earned. */
async function finishIfDone(tripId, session) {
  const stops = await TripStop.find({ tripId }).session(session).lean();
  if (stops.some((s) => !FINISHED_STOPS.includes(s.status))) return false;
  const earnings = stops
    .filter((s) => s.status === 'delivered')
    .reduce((sum, s) => sum + s.cashDue, 0);
  await Trip.updateOne(
    { _id: tripId, status: 'in_progress' },
    { status: 'completed', completedAt: now(), earnings },
    { session },
  );
  return true;
}

/** Marks one order delivered and asks the customer to confirm the gallons. */
async function recordDelivery({ order, stop, businessName, by }, session) {
  const time = now();
  await TripStop.updateOne(
    { _id: stop._id },
    { status: 'delivered', deliveredAt: time },
    { session },
  );
  const updated = await Order.updateOne(
    { _id: order._id, status: 'en_route' },
    {
      status: 'delivered',
      deliveredAt: time,
      deliveredGallons: order.gallons,
      $push: { timeline: stamp('delivered', by) },
    },
    { session },
  );
  if (!updated.modifiedCount)
    throw new AppError('TRIP_STOP_ORDER', 'This stop has already moved on.');
  const vars = {
    ...orderVars(order),
    home: formatHome(order.homeId),
    owner: businessName,
  };
  await emailCustomer(order, 'delivered', vars, session);
  await rebuildHomeStats(order.ownerId, order.homeId._id, session);
}

/**
 * Checks the customer's code and completes the stop (spec 11.5). The attempt is counted first,
 * outside the transaction, so a failed try can never be rolled back or raced.
 */
export async function completeStop(owner, tripId, stopId, code) {
  const { trip, stop } = await currentStop(owner, tripId, stopId);
  if (stop.status !== 'filling')
    throw new AppError('TRIP_STOP_ORDER', 'Start filling before entering the code.');
  const counted = await Order.findOneAndUpdate(
    { _id: stop.orderId, status: 'en_route', codeAttempts: { $lt: MAX_CODE_ATTEMPTS } },
    { $inc: { codeAttempts: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!counted) throw stopLocked();

  if (!safeEqual(hashDeliveryCode(counted._id, code), counted.codeHash)) {
    const attemptsLeft = MAX_CODE_ATTEMPTS - counted.codeAttempts;
    if (attemptsLeft > 0)
      throw new AppError('TRIP_CODE_MISMATCH', 'That code does not match. Please try again.', {
        attemptsLeft,
      });
    await transact(async ({ session }) => {
      await TripStop.updateOne({ _id: stopId }, { status: 'failed_code' }, { session });
      await Dispute.create(
        [
          {
            orderId: counted._id,
            tripId,
            ownerId: owner._id,
            raisedBy: 'owner',
            reason: 'other',
            note: 'Stop locked after five wrong delivery codes',
          },
        ],
        { session },
      );
      await finishIfDone(tripId, session);
    });
    await publishTrip(trip);
    throw stopLocked();
  }

  const finished = await transact(async ({ session }) => {
    const [order] = await withPeople(Order.find({ _id: counted._id }).session(session));
    await recordDelivery({ order, stop, businessName: owner.businessName, by: 'driver' }, session);
    return finishIfDone(tripId, session);
  });
  await notify(owner.userId, 'delivered', 'Delivered', formatGallons(stop.gallons), '/o/trip');
  if (finished) track('trip_completed', { tripId });
  await publishTrip(trip);
  return { tripCompleted: finished };
}

async function cancelStops(stops, { reason, template }, session) {
  const orders = await withPeople(
    Order.find({ _id: { $in: stops.map((s) => s.orderId) } }).session(session),
  );
  await TripStop.updateMany(
    { _id: { $in: stops.map((s) => s._id) } },
    { status: 'skipped', skipReason: reason },
    { session },
  );
  await Order.updateMany(
    { _id: { $in: orders.map((o) => o._id) }, status: { $in: ['accepted', 'en_route'] } },
    { status: 'cancelled', cancelReason: reason, $push: { timeline: stamp('cancelled', 'owner') } },
    { session },
  );
  for (const order of orders) await emailCustomer(order, template, { reason }, session);
}

export async function skipStop(owner, tripId, stopId, reason) {
  const { trip, stop } = await currentStop(owner, tripId, stopId);
  await transact(async ({ session }) => {
    await cancelStops([stop], { reason, template: 'stop_skipped' }, session);
    await finishIfDone(tripId, session);
  });
  await publishTrip(trip);
}

export async function abortTrip(owner, tripId, reason) {
  const trip = await ownTrip(owner, tripId);
  await transact(async ({ session }) => {
    const stops = await TripStop.find({ tripId }).session(session).lean();
    const earnings = stops
      .filter((s) => s.status === 'delivered')
      .reduce((sum, s) => sum + s.cashDue, 0);
    const aborted = await Trip.updateOne(
      { _id: tripId, status: { $in: ['scheduled', 'in_progress'] } },
      { status: 'aborted', abortReason: reason, completedAt: now(), earnings },
      { session },
    );
    if (!aborted.modifiedCount) throw new AppError('TRIP_ENDED', 'This trip has already ended.');
    const left = stops.filter((s) => !FINISHED_STOPS.includes(s.status));
    await cancelStops(left, { reason, template: 'trip_aborted' }, session);
  });
  await publishTrip(trip);
}

/** An admin's answer for a stop locked by wrong codes: was the water delivered or not? */
export async function settleLockedStop(orderId, outcome) {
  await transact(async ({ session }) => {
    const [order] = await withPeople(
      Order.find({ _id: orderId, status: 'en_route' }).session(session),
    );
    const stop = await TripStop.findOne({ orderId, status: 'failed_code' }).session(session).lean();
    if (!order || !stop)
      throw new AppError('DISPUTE_SETTLED', 'This order has already been settled.');
    if (outcome === 'delivered') {
      const owner = await Owner.findById(order.ownerId).session(session).lean();
      await recordDelivery({ order, stop, businessName: owner.businessName, by: 'admin' }, session);
      await Trip.updateOne(
        { _id: stop.tripId, status: { $ne: 'in_progress' } },
        { $inc: { earnings: stop.cashDue } },
        { session },
      );
    } else {
      await Order.updateOne(
        { _id: orderId },
        {
          status: 'cancelled',
          cancelReason: 'Not delivered',
          $push: { timeline: stamp('cancelled', 'admin') },
        },
        { session },
      );
      const reason = 'the delivery code did not match';
      await emailCustomer(order, 'stop_skipped', { reason }, session);
    }
  });
  await publish(orderChannel(orderId), 'changed');
}
