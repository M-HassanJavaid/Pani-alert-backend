import { env } from '../../config/env.js';
import { now } from '../../lib/clock.js';
import { getSettings } from '../../lib/settings.js';
import { HomeStats, Order, Pool, Trip, TripStop } from '../../models/orders.js';
import { Home } from '../../models/people.js';
import { activeTanker } from '../owners/owners.service.js';
import { distanceM, fromPoint, nearestNeighbourRoute } from '../../rules/geo.js';
import { ownerDeadline } from '../../rules/pool.js';
import { nextRefillAt } from '../../rules/refill.js';
import {
  ACTIVE_ORDER_STATUSES,
  DAY_MS,
  formatHome,
  maskPhone,
  startOfLocalDay,
} from '../../shared/index.js';
import { FINISHED_STOPS, withPeople } from './trips.service.js';

/** How many of this owner's regular homes near a pool should run low today. */
async function dueNearby(owner, pool, radiusM) {
  const tomorrow = new Date(startOfLocalDay(now()).getTime() + DAY_MS);
  const stats = await HomeStats.find({ ownerId: owner._id }).lean();
  const ids = stats.filter((s) => nextRefillAt(s) < tomorrow).map((s) => s.homeId);
  if (!ids.length) return 0;
  const busy = await Order.find({
    homeId: { $in: ids },
    status: { $in: ACTIVE_ORDER_STATUSES },
  }).distinct('homeId');
  const homes = await Home.find({ _id: { $in: ids, $nin: busy }, status: 'active' }).lean();
  return homes.filter(
    (h) => distanceM(h.location.coordinates, pool.anchorLocation.coordinates) <= radiusM,
  ).length;
}

/** Requests waiting for an answer. Phone numbers stay masked until the owner accepts. */
export async function requestsView(owner) {
  const [pools, settings, tanker] = await Promise.all([
    Pool.find({ ownerId: owner._id, status: { $in: ['open', 'locked'] } })
      .sort({ windowStart: 1, _id: 1 })
      .populate('areaId')
      .lean(),
    getSettings(),
    activeTanker(owner._id),
  ]);
  const requests = await Promise.all(
    pools.map(async (pool) => {
      const orders = await withPeople(Order.find({ poolId: pool._id, status: 'requested' }));
      const start = tanker.waterSourceLocation ?? pool.anchorLocation;
      const route = nearestNeighbourRoute(
        start.coordinates,
        orders.map((order) => ({ order, coordinates: order.homeId.location.coordinates })),
      );
      return {
        id: pool._id,
        type: pool.private ? 'solo' : 'pool',
        status: pool.status,
        area: pool.areaId.name,
        windowStart: pool.windowStart,
        windowEnd: pool.windowEnd,
        filledGallons: pool.filledGallons,
        capacityGallons: pool.capacityGallons,
        earnings: orders.reduce((sum, o) => sum + o.total, 0),
        belowMinimum: pool.filledGallons < owner.minTripGallons,
        respondBy: pool.lockedAt
          ? ownerDeadline(pool, settings.ownerTimeoutMinutes, settings.quietHours)
          : null,
        cutoffAt: pool.cutoffAt,
        dueNearby: pool.private ? 0 : await dueNearby(owner, pool, settings.poolRadiusM),
        tankerStart: fromPoint(tanker.waterSourceLocation),
        stops: route.map(({ order, distanceM: metres }) => ({
          id: order._id,
          home: formatHome(order.homeId),
          area: order.homeId.areaId.name,
          phone: maskPhone(order.customerId.userId.phone),
          location: fromPoint(order.homeId.location),
          gallons: order.gallons,
          distanceM: metres,
        })),
      };
    }),
  );
  return requests.filter((r) => r.stops.length);
}

export async function tripView(trip) {
  const [stops, tanker] = await Promise.all([
    TripStop.find({ tripId: trip._id }).sort({ sequence: 1 }).lean(),
    activeTanker(trip.ownerId),
  ]);
  const orders = await withPeople(Order.find({ _id: { $in: stops.map((s) => s.orderId) } }));
  const byId = new Map(orders.map((o) => [String(o._id), o]));
  const current =
    trip.status === 'in_progress' && stops.find((s) => !FINISHED_STOPS.includes(s.status));
  return {
    id: trip._id,
    status: trip.status,
    windowStart: trip.windowStart,
    windowEnd: trip.windowEnd,
    totalGallons: trip.totalGallons,
    deliveredGallons: stops
      .filter((s) => s.status === 'delivered')
      // What the customer confirmed, once they have.
      .reduce((sum, s) => sum + (byId.get(String(s.orderId)).deliveredGallons ?? s.gallons), 0),
    earnings: trip.earnings,
    completedAt: trip.completedAt ?? null,
    abortReason: trip.abortReason ?? null,
    tankerStart: fromPoint(tanker?.waterSourceLocation),
    currentStopId: current?._id ?? null,
    supportPhone: env.SUPPORT_PHONE,
    stops: stops.map((s) => {
      const order = byId.get(String(s.orderId));
      const active = !FINISHED_STOPS.includes(s.status);
      return {
        id: s._id,
        sequence: s.sequence,
        status: s.status,
        home: formatHome(order.homeId),
        area: order.homeId.areaId.name,
        landmark: order.homeId.landmark ?? null,
        location: fromPoint(order.homeId.location),
        gallons: s.gallons,
        cashDue: s.cashDue,
        distanceM: s.distanceM,
        skipReason: s.skipReason ?? null,
        // Contact details only while the driver still has to go there (spec 2.3).
        customer: active
          ? { name: order.customerId.userId.name ?? null, phone: order.customerId.userId.phone }
          : null,
      };
    }),
  };
}

/** The running trip, or else the next scheduled one, plus the rest of the schedule. */
export async function activeTripView(owner) {
  const [running, scheduled] = await Promise.all([
    Trip.findOne({ ownerId: owner._id, status: 'in_progress' }).lean(),
    Trip.find({ ownerId: owner._id, status: 'scheduled' }).sort({ windowStart: 1 }).lean(),
  ]);
  const active = running ?? scheduled[0];
  const later = scheduled.filter((t) => t !== active);
  return {
    trip: active ? await tripView(active) : null,
    later: later.map((t) => ({
      id: t._id,
      windowStart: t.windowStart,
      windowEnd: t.windowEnd,
      totalGallons: t.totalGallons,
    })),
  };
}
