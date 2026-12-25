import { deliveryCodeFor } from '../../lib/crypto.js';
import { getSettings } from '../../lib/settings.js';
import { Order, Pool, Trip, TripStop } from '../../models/orders.js';
import { Owner, Tanker } from '../../models/owners.js';
import { User } from '../../models/people.js';
import { EmailMessage } from '../../models/system.js';
import { fromPoint } from '../../rules/geo.js';
import { now } from '../../lib/clock.js';
import { ACTIVE_ORDER_STATUSES, FULFILLED_ORDER_STATUSES, formatHome } from '../../shared/index.js';

const ASSIGNED = ['accepted', 'en_route', 'delivered'];
const firstName = (name) => name?.trim().split(/\s+/)[0] ?? null;

/** One row of "My orders". */
export const orderRow = (order, ownerName, { stopLocked = false } = {}) => ({
  id: order._id,
  number: order.number,
  status: order.status,
  mode: order.mode,
  gallons: order.gallons,
  deliveredGallons: order.deliveredGallons ?? null,
  amount: order.finalAmount ?? order.total,
  flagged:
    FULFILLED_ORDER_STATUSES.includes(order.status) && order.deliveredGallons < order.gallons,
  windowStart: order.windowStart,
  windowEnd: order.windowEnd,
  createdAt: order.createdAt,
  ownerName,
  /** Five wrong codes were entered, so support has to say what happened. */
  stopLocked,
});

/** Rows for a list of orders, which need `ownerId` populated. */
export async function orderRows(orders) {
  const moving = orders.filter((o) => o.status === 'en_route').map((o) => o._id);
  const locked = moving.length
    ? await TripStop.find({ orderId: { $in: moving }, status: 'failed_code' }).distinct('orderId')
    : [];
  return orders.map((o) =>
    orderRow(o, o.ownerId.businessName, { stopLocked: locked.some((id) => id.equals(o._id)) }),
  );
}

/** Where this customer's stop stands in the run. Never says who the other stops are. */
async function trackingView(order) {
  const stop = await TripStop.findOne({ orderId: order._id }).lean();
  if (!stop) return null;
  const { minutesPerStop } = await getSettings();
  const [trip, stopsBefore] = await Promise.all([
    Trip.findById(stop.tripId).lean(),
    TripStop.countDocuments({
      tripId: stop.tripId,
      sequence: { $lt: stop.sequence },
      status: { $in: ['pending', 'arrived', 'filling'] },
    }),
  ]);
  const tanker = await Tanker.findById(trip.tankerId).lean();
  return {
    stopStatus: stop.status,
    stopsBefore,
    etaMinutes: stop.status === 'pending' ? (stopsBefore + 1) * minutesPerStop : 0,
    tankerStart: fromPoint(tanker.waterSourceLocation),
    vehicleNo: tanker.vehicleNo,
  };
}

/** Homes emailed about this trip, with what came of it. House and lane only. */
async function alertsView(order, pool) {
  // By order too: switching to solo moves the order to another pool.
  const sent = await EmailMessage.find({
    $or: [{ 'refs.poolId': pool._id }, { 'refs.orderId': order._id }],
    purpose: 'neighbour_alert',
  })
    .populate('refs.homeId')
    .lean();
  const joined = await Order.find({
    poolId: pool._id,
    status: { $in: ACTIVE_ORDER_STATUSES },
  }).lean();
  return sent
    .filter((m) => m.refs.homeId && !m.refs.homeId._id.equals(order.homeId))
    .map((m) => ({
      label: formatHome(m.refs.homeId),
      status: m.status === 'queued' ? 'queued' : m.status === 'failed' ? 'failed' : 'sent',
      joinedGallons: joined.find((o) => o.homeId.equals(m.refs.homeId._id))?.gallons ?? null,
    }))
    .filter((a) => a.status !== 'failed' || a.joinedGallons);
}

/** Everything the request, track and confirm screens show. Expects an order from `ownOrder`. */
export async function orderDetail(order) {
  const [pool, owner] = await Promise.all([
    Pool.findById(order.poolId).lean(),
    Owner.findById(order.ownerId).lean(),
  ]);
  const members = await Order.find({
    poolId: pool._id,
    status: { $in: [...ACTIVE_ORDER_STATUSES, ...FULFILLED_ORDER_STATUSES] },
  })
    .sort({ _id: 1 })
    .populate('homeId')
    .lean();
  const assigned = ASSIGNED.includes(order.status);
  const [tracking, driver, alerts] = await Promise.all([
    assigned ? trackingView(order) : null,
    assigned ? User.findById(owner.userId).lean() : null,
    order.status === 'requested' ? alertsView(order, pool) : [],
  ]);
  return {
    ...orderRow(order, owner.businessName, { stopLocked: tracking?.stopStatus === 'failed_code' }),
    home: { label: formatHome(order.home), location: fromPoint(order.home.location) },
    price: {
      ...order.quote,
      deliveryShare: order.deliveryShare,
      total: order.total,
      savedVsSolo: order.quote.deliveryCharge - order.deliveryShare,
      quotedTotal: order.quote.total,
      soloTotal: order.quote.subtotal + order.quote.deliveryCharge,
    },
    reason: order.declineReason ?? order.cancelReason ?? null,
    timeline: order.timeline.map(({ status, at }) => ({ status, at })),
    deliveredAt: order.deliveredAt ?? null,
    pool: {
      id: pool._id,
      private: pool.private,
      status: pool.status,
      open: pool.status === 'open' && pool.cutoffAt > now(),
      cutoffAt: pool.cutoffAt,
      capacityGallons: pool.capacityGallons,
      members: members.map((m) => ({
        label: formatHome(m.homeId),
        gallons: m.gallons,
        total: m.total,
        isYou: m._id.equals(order._id),
      })),
    },
    alerts,
    alertsReady: Boolean(order.alertsHandledAt),
    owner: {
      businessName: owner.businessName,
      rating: owner.ratingCount ? Math.round(owner.ratingAvg * 10) / 10 : null,
      ratingCount: owner.ratingCount,
      verified: Boolean(owner.verifiedAt),
      ...(assigned && {
        vehicleNo: tracking?.vehicleNo,
        driverName: firstName(driver?.name),
        driverPhone: driver?.phone,
      }),
    },
    tracking,
    deliveryCode: ['accepted', 'en_route'].includes(order.status)
      ? deliveryCodeFor(order._id)
      : null,
  };
}
