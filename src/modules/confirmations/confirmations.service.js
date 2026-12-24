import { now } from '../../lib/clock.js';
import { transact } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { publish } from '../../lib/live.js';
import { track } from '../../lib/logger.js';
import {
  DeliveryConfirmation,
  Dispute,
  Order,
  Payment,
  Rating,
  Trip,
  TripStop,
} from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { User } from '../../models/people.js';
import { HOUR_MS, amountAfterDelivery, formatHome } from '../../shared/index.js';
import { orderChannel, orderRefs, orderVars } from '../orders/messages.js';
import { ownOrder, publishPool } from '../orders/orders.service.js';
import { enqueueEmail } from '../email/outbox.js';
import { rebuildHomeStats, rebuildReliability } from '../stats/stats.service.js';
import { notify } from '../system/audit.js';
import { withPeople } from '../trips/trips.service.js';

const AUTO_CLOSE_HOURS = 24;
const REMIND_HOURS = 2;

const paymentFor = (received, amount) =>
  ({
    all: { status: 'collected', amount, collectedAt: now() },
    less: {
      status: 'adjusted',
      amount,
      collectedAt: now(),
      adjustmentReason: 'Customer received less than ordered',
    },
    none: { status: 'waived', amount: 0, adjustmentReason: 'Customer received nothing' },
  })[received];

/** Closes the loop on a delivery (spec 11.5): confirmation, payment, rating, flags and stats. */
export async function confirmDelivery(user, orderId, input) {
  const { received, receivedGallons, stars, note } = input;
  const order = await ownOrder(user, orderId);
  if (received === 'less' && receivedGallons >= order.gallons) {
    const message = 'Enter fewer gallons than you ordered.';
    throw new AppError('VALIDATION', message, { fields: { receivedGallons: message } });
  }
  const amount = amountAfterDelivery({ ...order, received, receivedGallons });
  const deliveredGallons = { all: order.gallons, less: receivedGallons, none: 0 }[received];
  const short = received !== 'all';

  await transact(async ({ session }) => {
    const updated = await Order.updateOne(
      { _id: orderId, status: 'delivered' },
      {
        status: 'confirmed',
        finalAmount: amount,
        deliveredGallons,
        $push: { timeline: { status: 'confirmed', at: now(), by: 'customer' } },
      },
      { session },
    );
    if (!updated.modifiedCount)
      throw new AppError('ORDER_NOT_DELIVERED', 'This order is not waiting for your confirmation.');
    const time = now();
    await DeliveryConfirmation.create(
      [
        {
          orderId,
          received,
          receivedGallons: deliveredGallons,
          note,
          confirmedAt: time,
          source: 'web',
        },
      ],
      { session },
    );
    await Payment.create([{ orderId, ...paymentFor(received, amount) }], { session });

    if (stars) {
      await Rating.create(
        [{ orderId, ownerId: order.ownerId, customerId: order.customerId, stars, comment: note }],
        { session },
      );
      const total = { $add: [{ $multiply: ['$ratingAvg', '$ratingCount'] }, stars] };
      const count = { $add: ['$ratingCount', 1] };
      await Owner.updateOne(
        { _id: order.ownerId },
        [{ $set: { ratingAvg: { $divide: [total, count] }, ratingCount: count } }],
        { session, updatePipeline: true },
      );
    }

    if (short) {
      const stop = await TripStop.findOneAndUpdate(
        { orderId },
        { cashDue: amount },
        { session },
      ).lean();
      await Trip.updateOne(
        { _id: stop.tripId },
        { $push: { flags: { orderId, type: received === 'none' ? 'none' : 'short', at: time } } },
        { session },
      );
      // While a trip is running, its earnings are added up from the stops when it ends.
      await Trip.updateOne(
        { _id: stop.tripId, status: { $in: ['completed', 'aborted'] } },
        { $inc: { earnings: amount - stop.cashDue } },
        { session },
      );
      await Dispute.create(
        [
          {
            orderId,
            tripId: stop.tripId,
            ownerId: order.ownerId,
            raisedBy: 'customer',
            reason: received === 'none' ? 'none' : 'short',
            claimedGallons: deliveredGallons,
            note,
          },
        ],
        { session },
      );
      const owner = await Owner.findById(order.ownerId).session(session).lean();
      const ownerUser = await User.findById(owner.userId).session(session).lean();
      await enqueueEmail(
        {
          to: ownerUser.email,
          userId: ownerUser._id,
          purpose: 'owner_alert',
          template: 'owner_short_delivery',
          vars: { home: formatHome(order.home) },
          dedupeKey: `order:${orderId}:short`,
          refs: orderRefs(order),
        },
        session,
      );
    }
    await rebuildHomeStats(order.ownerId, order.homeId, session);
  });

  track('delivery_confirmed', { orderId, received });
  if (short) {
    track('short_delivery_flagged', { orderId });
    const owner = await Owner.findById(order.ownerId).lean();
    await notify(
      owner.userId,
      'short_delivery',
      'Short delivery reported',
      formatHome(order.home),
      '/o/dash',
    );
  }
  await rebuildReliability(order.ownerId);
  await publishPool({ _id: order.poolId, ownerId: order.ownerId });
  return { amount };
}

/** Job: closes deliveries nobody confirmed within 24 hours. The amount stands. */
export async function autoClose(time) {
  const due = await Order.find({
    status: 'delivered',
    deliveredAt: { $lte: new Date(time.getTime() - AUTO_CLOSE_HOURS * HOUR_MS) },
  }).lean();
  let closed = 0;
  for (const order of due) {
    const done = await transact(async ({ session }) => {
      const updated = await Order.updateOne(
        { _id: order._id, status: 'delivered' },
        {
          status: 'auto_closed',
          finalAmount: order.total,
          $push: { timeline: { status: 'auto_closed', at: time, by: 'system' } },
        },
        { session },
      );
      if (!updated.modifiedCount) return false;
      await DeliveryConfirmation.create(
        [
          {
            orderId: order._id,
            received: 'all',
            receivedGallons: order.gallons,
            confirmedAt: time,
            source: 'auto',
          },
        ],
        { session },
      );
      await Payment.create([{ orderId: order._id, ...paymentFor('all', order.total) }], {
        session,
      });
      return true;
    });
    if (!done) continue;
    closed += 1;
    await publish(orderChannel(order._id), 'changed');
  }
  return closed;
}

/** Job: one reminder to confirm, two hours after delivery. */
export async function remindToConfirm(time) {
  const due = await withPeople(
    Order.find({
      status: 'delivered',
      confirmReminderAt: null,
      deliveredAt: { $lte: new Date(time.getTime() - REMIND_HOURS * HOUR_MS) },
    }),
  );
  for (const order of due) {
    const owner = await Owner.findById(order.ownerId).lean();
    await enqueueEmail({
      to: order.customerId.userId.email,
      userId: order.customerId.userId._id,
      purpose: 'order_update',
      template: 'delivered',
      vars: {
        ...orderVars(order),
        home: formatHome(order.homeId),
        owner: owner.businessName,
      },
      dedupeKey: `order:${order._id}:confirm-reminder`,
      refs: { ...orderRefs(order), homeId: order.homeId._id },
    });
    await Order.updateOne({ _id: order._id }, { confirmReminderAt: time });
  }
  return due.length;
}
