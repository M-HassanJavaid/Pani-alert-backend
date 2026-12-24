import { now } from '../../lib/clock.js';
import { getSettings } from '../../lib/settings.js';
import { DeliveryConfirmation, HomeStats, Order, Rating } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { summariseDeliveries } from '../../rules/refill.js';
import { reliabilityScore } from '../../rules/reliability.js';
import { DAY_MS, FULFILLED_ORDER_STATUSES } from '../../shared/index.js';

/** Recomputes one owner's statistics for one home from its delivered orders. */
export async function rebuildHomeStats(ownerId, homeId, session) {
  const { roughGallonsPerDay } = await getSettings();
  const orders = await Order.find({
    ownerId,
    homeId,
    status: { $in: FULFILLED_ORDER_STATUSES },
    deliveredGallons: { $gt: 0 },
  })
    .session(session ?? null)
    .lean();
  const stats = summariseDeliveries(
    orders.map((o) => ({ at: o.deliveredAt, gallons: o.deliveredGallons })),
    roughGallonsPerDay,
  );
  if (!stats) return HomeStats.deleteOne({ ownerId, homeId }, { session });
  // $set keeps the reminder fields.
  return HomeStats.updateOne({ ownerId, homeId }, { $set: stats }, { upsert: true, session });
}

/** Nightly check that repairs any statistics that drifted. */
export async function rebuildAllStats() {
  const pairs = await Order.aggregate([
    { $match: { status: { $in: FULFILLED_ORDER_STATUSES } } },
    { $group: { _id: { ownerId: '$ownerId', homeId: '$homeId' } } },
  ]);
  for (const { _id } of pairs) await rebuildHomeStats(_id.ownerId, _id.homeId);
  const owners = await Owner.find({ status: { $in: ['active', 'paused'] } }).distinct('_id');
  for (const id of owners) await rebuildReliability(id);
  return { homes: pairs.length, owners: owners.length };
}

/** Rolling 90-day score (spec 5.8). Requests left unanswered count as late. */
export async function rebuildReliability(ownerId) {
  const { reliabilityWeights } = await getSettings();
  const since = new Date(now().getTime() - 90 * DAY_MS);
  const [delivered, unanswered] = await Promise.all([
    Order.find({ ownerId, deliveredAt: { $gte: since } }, 'deliveredAt windowEnd').lean(),
    Order.countDocuments({ ownerId, status: 'expired', windowStart: { $gte: since } }),
  ]);
  const [answers, ratings] = await Promise.all([
    DeliveryConfirmation.find({
      orderId: { $in: delivered.map((o) => o._id) },
      source: { $ne: 'auto' },
    }).lean(),
    Rating.find({ ownerId, createdAt: { $gte: since } }, 'stars').lean(),
  ]);
  const onTime = delivered.filter((o) => o.deliveredAt <= o.windowEnd).length;
  const share = (part, whole) => (whole ? part / whole : null);
  const score = reliabilityScore(
    {
      onTimeRate: share(onTime, delivered.length + unanswered),
      confirmedRate: share(answers.filter((a) => a.received === 'all').length, answers.length),
      averageStars: share(
        ratings.reduce((sum, r) => sum + r.stars, 0),
        ratings.length,
      ),
    },
    reliabilityWeights,
  );
  await Owner.updateOne({ _id: ownerId }, { reliabilityScore: score });
  return score;
}
