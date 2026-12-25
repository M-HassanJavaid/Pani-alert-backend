import { now } from '../../lib/clock.js';
import { track } from '../../lib/logger.js';
import { getSettings } from '../../lib/settings.js';
import { Order, Pool } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { CustomerProfile, Home } from '../../models/people.js';
import { ACTIVE_ORDER_STATUSES, HOUR_MS, formatNumber, formatWindow } from '../../shared/index.js';
import { enqueueEmail } from '../email/outbox.js';

/**
 * Emails opted-in homes within reach about a new order (spec 5.3). Runs after the order commits;
 * a worker job repeats it if the process stopped first. The dedupe key makes repeats harmless.
 */
export async function sendNeighbourAlerts(orderId) {
  const order = await Order.findOne({ _id: orderId, alertsHandledAt: null }).lean();
  if (!order) return 0;
  const [home, pool, owner, settings] = await Promise.all([
    Home.findById(order.homeId).lean(),
    Pool.findById(order.poolId).lean(),
    Owner.findById(order.ownerId).lean(),
    getSettings(),
  ]);
  let queued = 0;
  if (order.status === 'requested' && ['open', 'locked'].includes(pool.status)) {
    const nearby = await Home.find({
      _id: { $ne: home._id },
      status: 'active',
      emailConsent: true,
      areaId: { $in: owner.areaIds },
      location: { $nearSphere: { $geometry: home.location, $maxDistance: settings.poolRadiusM } },
    }).lean();
    // A home that already has an order cannot place another, here or in any other trip.
    const busy = await Order.find({
      homeId: { $in: nearby.map((h) => h._id) },
      $or: [{ poolId: pool._id }, { status: { $in: ACTIVE_ORDER_STATUSES } }],
    }).distinct('homeId');
    const neighbours = nearby.filter((h) => !busy.some((id) => id.equals(h._id)));
    // A full trip cannot be joined, so those neighbours get the plain notice.
    const joinable = pool.status === 'open' && !pool.private;
    const profiles = await CustomerProfile.find({
      _id: { $in: neighbours.map((n) => n.customerId) },
    })
      .populate('userId')
      .lean();
    const byId = new Map(profiles.map((p) => [String(p._id), p]));
    const tell = async (neighbour) => {
      const profile = byId.get(String(neighbour.customerId));
      if (profile?.userId.status !== 'active') return;
      const result = await enqueueEmail({
        to: profile.userId.email,
        userId: profile.userId._id,
        purpose: 'neighbour_alert',
        template: joinable ? 'neighbour_alert_pool' : 'neighbour_alert_solo',
        vars: {
          lane: home.lane,
          window: formatWindow(order.windowStart, order.windowEnd),
          filled: formatNumber(pool.filledGallons),
          cap: formatNumber(pool.capacityGallons),
        },
        dedupeKey: `pool:${pool._id}:alert:${neighbour._id}`,
        refs: { orderId: order._id, poolId: pool._id, homeId: neighbour._id },
        prompt: joinable ? { kind: 'join' } : undefined,
      });
      if (result.queued) queued += 1;
    };
    await Promise.all(neighbours.map(tell));
  }
  await Order.updateOne({ _id: order._id }, { alertsHandledAt: now() });
  if (queued) track('neighbour_alert_sent', { orderId, count: queued });
  return queued;
}

/** Worker job: picks up orders whose alerts were never handled. */
export async function sweepNeighbourAlerts() {
  const time = now().getTime();
  const missed = await Order.find({
    alertsHandledAt: null,
    status: 'requested',
    createdAt: { $gt: new Date(time - HOUR_MS), $lt: new Date(time - 30_000) },
  }).distinct('_id');
  for (const id of missed) await sendNeighbourAlerts(id);
  return missed.length;
}
