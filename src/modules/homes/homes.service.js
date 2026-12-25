import { AppError, notFound } from '../../lib/errors.js';
import { now } from '../../lib/clock.js';
import { transact } from '../../lib/db.js';
import { track } from '../../lib/logger.js';
import { getSettings } from '../../lib/settings.js';
import { Order, Pool } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { Area, CustomerProfile, Home, User } from '../../models/people.js';
import { fromPoint, toPoint } from '../../rules/geo.js';
import { nextRefillAt, summariseDeliveries, tankLevel } from '../../rules/refill.js';
import { ACTIVE_ORDER_STATUSES, FULFILLED_ORDER_STATUSES, formatHome } from '../../shared/index.js';

/** The owner's own view of a home. Expects `areaId` to be populated. */
export const homeView = (home) => ({
  id: home._id,
  label: formatHome(home),
  area: { id: home.areaId._id, name: home.areaId.name },
  lane: home.lane,
  houseNo: home.houseNo,
  landmark: home.landmark ?? '',
  type: home.type,
  tankGallons: home.tankGallons,
  location: fromPoint(home.location),
  hasOwner: Boolean(home.ownerId),
});

export const profileOf = (user) => CustomerProfile.findOne({ userId: user._id }).lean();

/** The home, only if it belongs to this customer. Anything else looks like it does not exist. */
export async function ownHome(user, homeId, session) {
  const profile = await CustomerProfile.findOne({ userId: user._id })
    .session(session ?? null)
    .lean();
  const home = await Home.findOne({ _id: homeId, customerId: profile._id, status: 'active' })
    .session(session ?? null)
    .populate('areaId')
    .lean();
  if (!home) throw notFound('That home');
  return { profile, home };
}

async function checkedArea(location, areaId) {
  const area = await Area.findOne({
    active: true,
    polygon: { $geoIntersects: { $geometry: toPoint(location) } },
  }).lean();
  if (!area) throw new AppError('HOME_OUTSIDE_AREA', 'We do not serve this area yet.');
  if (!area._id.equals(areaId)) {
    const message = `The pin is in ${area.name}. Move the pin or change the area.`;
    throw new AppError('HOME_AREA_MISMATCH', message, { fields: { areaId: message } });
  }
  return area;
}

/** The inviting owner if they serve the area, otherwise the longest-standing owner who does. */
async function assignOwner(profile, areaId) {
  const serves = { status: { $in: ['active', 'paused'] }, areaIds: areaId };
  const invited =
    profile.preferredOwnerId &&
    (await Owner.findOne({ ...serves, _id: profile.preferredOwnerId }).lean());
  return invited || Owner.findOne(serves).sort({ createdAt: 1 }).lean();
}

const homeFields = ({ location, landmark, phone: _, name: __, ...rest }) => ({
  ...rest,
  landmark: landmark || undefined,
  location: toPoint(location),
});

const saveContact = async (user, { phone, name }, session) => {
  const contact = { ...(phone && { phone }), ...(name && { name }) };
  if (Object.keys(contact).length) await User.updateOne({ _id: user._id }, contact, { session });
};

/** Whether the driver would go somewhere else, or look for something else. */
const addressChanged = (home, next) =>
  String(home.areaId._id) !== next.areaId ||
  ['lane', 'houseNo', 'type'].some((k) => home[k] !== next[k]) ||
  (home.landmark ?? '') !== (next.landmark ?? '') ||
  toPoint(next.location).coordinates.some((c, i) => c !== home.location.coordinates[i]);

const assertNoActiveOrder = async (homeId) => {
  if (await Order.exists({ homeId, status: { $in: ACTIVE_ORDER_STATUSES } }))
    throw new AppError(
      'ORDER_ACTIVE_EXISTS',
      'Finish or cancel your active order before changing your address.',
    );
};

export async function createHome(user, input) {
  if (!input.phone && !user.phone) {
    const message = 'Enter a mobile number like 0300-1234567.';
    throw new AppError('VALIDATION', message, { fields: { phone: message } });
  }
  const profile = await profileOf(user);
  const area = await checkedArea(input.location, input.areaId);
  if (profile.defaultHomeId) await assertNoActiveOrder(profile.defaultHomeId);
  const owner = await assignOwner(profile, area._id);
  const home = await transact(async ({ session }) => {
    await saveContact(user, input, session);
    // Moving house: the old home keeps its history.
    await Home.updateMany(
      { customerId: profile._id, status: 'active' },
      { status: 'archived' },
      { session },
    );
    const [created] = await Home.create(
      [
        {
          ...homeFields(input),
          customerId: profile._id,
          ownerId: owner?._id,
          emailConsent: profile.remindersEnabled,
        },
      ],
      { session },
    );
    await CustomerProfile.updateOne(
      { _id: profile._id },
      { defaultHomeId: created._id },
      { session },
    );
    return created.toObject();
  });
  track('address_saved', { homeId: home._id });
  return homeView({ ...home, areaId: area });
}

/** Corrects an address. With `moved: true` the old home is archived and a new one is made. */
export async function updateHome(user, homeId, { moved, ...patch }) {
  const { home, profile } = await ownHome(user, homeId);
  const merged = {
    areaId: String(home.areaId._id),
    lane: home.lane,
    houseNo: home.houseNo,
    landmark: home.landmark,
    type: home.type,
    tankGallons: home.tankGallons,
    location: fromPoint(home.location),
    ...patch,
  };
  if (moved) return createHome(user, merged);
  // The tank size can change at any time.
  if (addressChanged(home, merged)) await assertNoActiveOrder(homeId);
  const area = await checkedArea(merged.location, merged.areaId);
  const owner = area._id.equals(home.areaId._id) ? null : await assignOwner(profile, area._id);
  await saveContact(user, patch);
  const updated = await Home.findByIdAndUpdate(
    homeId,
    { ...homeFields(merged), ...(owner && { ownerId: owner._id }) },
    { returnDocument: 'after' },
  ).lean();
  return homeView({ ...updated, areaId: area });
}

/** The customer's own refill estimate, from every delivery to this home. */
export async function refillEstimate(user, homeId) {
  await ownHome(user, homeId);
  const { roughGallonsPerDay } = await getSettings();
  const orders = await Order.find({
    homeId,
    status: { $in: FULFILLED_ORDER_STATUSES },
    deliveredGallons: { $gt: 0 },
  }).lean();
  const stats = summariseDeliveries(
    orders.map((o) => ({ at: o.deliveredAt, gallons: o.deliveredGallons })),
    roughGallonsPerDay,
  );
  if (!stats || stats.deliveries < 2) return { deliveries: stats?.deliveries ?? 0, estimate: null };
  return {
    deliveries: stats.deliveries,
    estimate: {
      nextRefillAt: nextRefillAt(stats),
      tankLevel: tankLevel(stats, now()),
      cycleDays: stats.cycleDays,
      usualGallons: stats.usualGallons,
      lastDeliveryAt: stats.lastDeliveryAt,
      rough: stats.rough,
    },
  };
}

/** Open trips this home could join. Shows the lane only, never which house ordered. */
export async function nearbyPools(user, homeId) {
  const { home } = await ownHome(user, homeId);
  const { poolRadiusM } = await getSettings();
  const owners = await Owner.find({ status: 'active', areaIds: home.areaId._id }).distinct('_id');
  const pools = await Pool.aggregate([
    {
      $geoNear: {
        near: home.location,
        key: 'anchorLocation',
        distanceField: 'distanceM',
        maxDistance: poolRadiusM,
        query: {
          status: 'open',
          private: false,
          cutoffAt: { $gt: now() },
          ownerId: { $in: owners },
          $expr: { $lt: ['$filledGallons', '$capacityGallons'] },
        },
      },
    },
    { $limit: 10 },
    { $lookup: { from: 'orders', localField: '_id', foreignField: 'poolId', as: 'orders' } },
    { $addFields: { first: { $first: '$orders' } } },
    {
      $lookup: { from: 'homes', localField: 'first.homeId', foreignField: '_id', as: 'firstHome' },
    },
  ]);
  return pools
    .filter(
      (p) =>
        !p.orders.some(
          (o) => o.homeId.equals(home._id) && ACTIVE_ORDER_STATUSES.includes(o.status),
        ),
    )
    .map((p) => ({
      id: p._id,
      lane: p.firstHome[0]?.lane ?? 'your area',
      filledGallons: p.filledGallons,
      capacityGallons: p.capacityGallons,
      windowStart: p.windowStart,
      windowEnd: p.windowEnd,
      distanceM: Math.round(p.distanceM),
    }));
}
