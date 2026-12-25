import { now } from '../../lib/clock.js';
import { HomeStats, Order, Pool, Trip } from '../../models/orders.js';
import { Dispute } from '../../models/orders.js';
import { Home } from '../../models/people.js';
import { Notification } from '../../models/system.js';
import { nextRefillAt } from '../../rules/refill.js';
import {
  ACTIVE_ORDER_STATUSES,
  DAY_MS,
  FULFILLED_ORDER_STATUSES,
  TZ_OFFSET_MS,
  formatHome,
  localDayKey,
  startOfLocalDay,
} from '../../shared/index.js';
import {
  forecastView,
  likelyOrders,
  suggestedSlot,
  visibleHome,
  cycleKey,
} from '../forecast/forecast.service.js';

const amountOf = (o) => o.finalAmount ?? o.total;
const sum = (list, pick) => list.reduce((total, x) => total + pick(x), 0);

const deliveredBetween = (ownerId, from, to) =>
  Order.find({
    ownerId,
    status: { $in: FULFILLED_ORDER_STATUSES },
    deliveredAt: { $gte: from, $lt: to },
  }).lean();

/** Gallons for each day from `from`, including days with none. */
function gallonsByDay(orders, from, days) {
  const totals = new Map();
  for (const o of orders) {
    const key = localDayKey(o.deliveredAt);
    totals.set(key, (totals.get(key) ?? 0) + o.deliveredGallons);
  }
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(from.getTime() + i * DAY_MS);
    return { date, gallons: totals.get(localDayKey(date)) ?? 0 };
  });
}

async function today(owner) {
  const from = startOfLocalDay(now());
  const to = new Date(from.getTime() + DAY_MS);
  const [orders, trips] = await Promise.all([
    deliveredBetween(owner._id, from, to),
    Trip.countDocuments({ ownerId: owner._id, startedAt: { $gte: from, $lt: to } }),
  ]);
  return { trips, gallons: sum(orders, (o) => o.deliveredGallons), earned: sum(orders, amountOf) };
}

const weekOf = async (owner) => {
  const from = new Date(startOfLocalDay(now()).getTime() - 6 * DAY_MS);
  return gallonsByDay(
    await deliveredBetween(owner._id, from, new Date(from.getTime() + 7 * DAY_MS)),
    from,
    7,
  );
};

const requestCount = (owner) =>
  Pool.countDocuments({
    ownerId: owner._id,
    status: { $in: ['open', 'locked'] },
    filledGallons: { $gt: 0 },
  });

export async function dashboardView(owner) {
  const time = now();
  const [tiles, week, requests, running, flags, activity, likely] = await Promise.all([
    today(owner),
    weekOf(owner),
    requestCount(owner),
    Trip.findOne({ ownerId: owner._id, status: 'in_progress' }).lean(),
    Dispute.find({ ownerId: owner._id, status: 'open', raisedBy: 'customer' })
      .sort({ createdAt: -1 })
      .limit(5)
      .populate({ path: 'orderId', populate: 'homeId' })
      .lean(),
    Notification.find({ userId: owner.userId }).sort({ createdAt: -1 }).limit(8).lean(),
    likelyOrders(owner, time),
  ]);
  const forecast = await forecastView(owner, undefined, likely);
  const soon = new Date(startOfLocalDay(time).getTime() + 4 * DAY_MS);
  return {
    today: {
      ...tiles,
      rating: owner.ratingCount ? Math.round(owner.ratingAvg * 10) / 10 : null,
      ratingCount: owner.ratingCount,
    },
    paused: owner.status === 'paused',
    requests,
    tripInProgress: running ? { id: running._id, totalGallons: running.totalGallons } : null,
    flags: flags.map((d) => ({
      id: d._id,
      home: formatHome(d.orderId.homeId),
      orderedGallons: d.orderId.gallons,
      claimedGallons: d.claimedGallons ?? 0,
      note: d.note ?? null,
      at: d.createdAt,
    })),
    likely: forecast.items.slice(0, 3),
    likelyCount: forecast.items.length,
    // The same homes as the Due soon page, which also lists those that have just ordered.
    dueSoon: likely.filter((i) => i.refillAt < soon).length,
    week,
    activity: activity.map((n) => ({
      id: n._id,
      type: n.type,
      title: n.title,
      body: n.body,
      at: n.createdAt,
    })),
  };
}

/** Small counts for the sidebar badges. */
export async function badgeCounts(owner) {
  const [requests, forecast] = await Promise.all([requestCount(owner), forecastView(owner)]);
  return { requests, alerts: forecast.items.filter((i) => i.reminder === 'not_sent').length };
}

const customerRow = (home, stats) => ({
  homeId: home._id,
  home: formatHome(home),
  area: home.areaId.name,
  cycleDays: stats?.cycleDays ?? null,
  rough: stats?.rough ?? false,
  usualGallons: stats?.usualGallons ?? null,
  lastDeliveryAt: stats?.lastDeliveryAt ?? null,
  emailConsent: home.emailConsent,
});

/** Homes this owner has delivered to or has an open order from. */
export async function customersView(owner, { q, sort, dir, page, limit }) {
  const [stats, open] = await Promise.all([
    HomeStats.find({ ownerId: owner._id }).lean(),
    Order.find({ ownerId: owner._id, status: { $in: ACTIVE_ORDER_STATUSES } }).distinct('homeId'),
  ]);
  const byHome = new Map(stats.map((s) => [String(s.homeId), s]));
  const homes = await Home.find({ _id: { $in: [...stats.map((s) => s.homeId), ...open] } })
    .populate('areaId')
    .lean();
  const needle = q.toLowerCase();
  const rows = homes
    .map((h) => customerRow(h, byHome.get(String(h._id))))
    .filter((r) => `${r.home} ${r.area}`.toLowerCase().includes(needle));
  const sign = dir === 'asc' ? 1 : -1;
  const compare = (a, b) =>
    typeof a === 'string' ? a.localeCompare(b, 'en', { numeric: true }) : a - b;
  rows.sort((a, b) => {
    const [x, y] = [a[sort], b[sort]];
    // Homes with no history always go last.
    if (x == null || y == null) return (x == null) - (y == null);
    return compare(x, y) * sign;
  });
  return { rows: rows.slice((page - 1) * limit, page * limit), total: rows.length };
}

export async function customerDetail(owner, homeId) {
  const { home, stats, open } = await visibleHome(owner, homeId);
  const item = (await likelyOrders(owner)).find((i) => i.home._id.equals(home._id));
  const last = await Order.findOne({
    ownerId: owner._id,
    homeId,
    status: { $in: FULFILLED_ORDER_STATUSES },
  })
    .sort({ deliveredAt: -1 })
    .lean();
  return {
    ...customerRow(home, stats),
    tankGallons: home.tankGallons,
    deliveries: stats?.deliveries ?? 0,
    gallonsPerDay: stats?.gallonsPerDay ?? null,
    history: stats?.history ?? [],
    nextRefillAt: stats ? nextRefillAt(stats) : null,
    probability: item?.probability ?? null,
    reason: item?.reason ?? null,
    usualPayment: last ? { method: 'cash', amount: amountOf(last) } : null,
    activeOrder: Boolean(open) || Boolean(item?.ordered),
    reminderSent:
      Boolean(stats?.lastReminderCycleKey) && stats.lastReminderCycleKey === cycleKey(stats),
    suggestedSlot: await suggestedSlot(),
  };
}

const parseDay = (day) => new Date(new Date(`${day}T00:00:00Z`).getTime() - TZ_OFFSET_MS);
const MAX_RANGE_DAYS = 366;

/** Earnings for a date range (Karachi days, both included). Defaults to the last seven days. */
export async function earningsView(owner, { from, to }) {
  const end = to ? parseDay(to) : startOfLocalDay(now());
  let start = from ? parseDay(from) : new Date(end.getTime() - 6 * DAY_MS);
  if (end - start > MAX_RANGE_DAYS * DAY_MS)
    start = new Date(end.getTime() - MAX_RANGE_DAYS * DAY_MS);
  const until = new Date(end.getTime() + DAY_MS);
  const [orders, trips, todayTotals, week] = await Promise.all([
    deliveredBetween(owner._id, start, until),
    Trip.find({
      ownerId: owner._id,
      status: { $in: ['completed', 'aborted'] },
      completedAt: { $gte: start, $lt: until },
    })
      .sort({ completedAt: -1 })
      .populate({ path: 'poolId', populate: 'areaId' })
      .lean(),
    today(owner),
    weekOf(owner),
  ]);
  const byTrip = new Map();
  for (const o of orders) {
    const key = String(o.poolId);
    byTrip.set(key, (byTrip.get(key) ?? 0) + o.deliveredGallons);
  }
  const earned = sum(orders, amountOf);
  const paidTrips = trips.filter((t) => byTrip.has(String(t.poolId._id)));
  return {
    from: localDayKey(start),
    to: localDayKey(end),
    today: todayTotals,
    range: {
      earned,
      trips: paidTrips.length,
      gallons: sum(orders, (o) => o.deliveredGallons),
      averagePerTrip: paidTrips.length
        ? Math.round(sum(paidTrips, (t) => t.earnings) / paidTrips.length)
        : 0,
      adjusted: sum(orders, (o) => o.total - amountOf(o)),
    },
    week,
    trips: paidTrips.map((t) => ({
      id: t._id,
      at: t.completedAt,
      area: t.poolId.areaId.name,
      gallons: byTrip.get(String(t.poolId._id)),
      earned: t.earnings,
      flagged: t.flags.length > 0,
    })),
  };
}
