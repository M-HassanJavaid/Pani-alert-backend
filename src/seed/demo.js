import mongoose from 'mongoose';
import { now } from '../lib/clock.js';
import { deliveryCodeFor, hashDeliveryCode, randomToken } from '../lib/crypto.js';
import { getSettings, windowLeadMs } from '../lib/settings.js';
import {
  DeliveryConfirmation,
  Dispute,
  Order,
  Payment,
  Pool,
  Rating,
  Trip,
  TripStop,
} from '../models/orders.js';
import { Owner, PriceList, Tanker } from '../models/owners.js';
import { Area, Consent, CustomerProfile, Home, User } from '../models/people.js';
import { Counter } from '../models/system.js';
import { quoteOrder, splitDelivery, waterCost } from '../rules/pricing.js';
import { settled } from '../lib/later.js';
import { placeOrder } from '../modules/orders/orders.service.js';
import { rebuildAllStats } from '../modules/stats/stats.service.js';
import {
  CONSENT_TEXT,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  WINDOW_HOURS,
  amountAfterDelivery,
  atLocalHour,
  localDayKey,
  upcomingWindows,
} from '../shared/index.js';

const MONTHS_OF_HISTORY = 6;
const CAPACITY = 3000;
const PRICES = { pricePer1000: 3200, deliveryCharge: 600 };

// Approximate rectangles, not surveyed boundaries: [west, south, east, north].
const AREAS = [
  { name: 'Gulshan-e-Iqbal Block 5', box: [67.086, 24.917, 67.097, 24.927] },
  { name: 'Gulshan-e-Iqbal Block 7', box: [67.097, 24.921, 67.108, 24.932] },
];

/** `cycle` is days between refills and `since` is days since the last one. */
const HOMES = [
  ['Ahmed Raza', 0, '12', 'Lane 4', 24.922, 67.0905, 1000, 8, 7, true],
  ['Sana Malik', 0, '15', 'Lane 4', 24.9223, 67.091, 1000, 9, 9, true],
  ['Usman Tariq', 0, '3', 'Lane 5', 24.9229, 67.0902, 1500, 12, 11, true],
  ['Fatima Noor', 0, '21', 'Lane 4', 24.9216, 67.0914, 1000, 10, 10, true],
  ['Hina Shah', 0, '7', 'Lane 6', 24.9235, 67.0912, 500, 5, 3, true],
  ['Imran Qureshi', 0, '30', 'Lane 2', 24.9208, 67.0899, 2000, 14, 13, true],
  ['Nadia Hussain', 0, '9', 'Lane 3', 24.9213, 67.0893, 1000, 7, 5, false],
  ['Kamran Ali', 1, '4', 'Lane 1', 24.9262, 67.1015, 1000, 9, 8, true],
  ['Rabia Aslam', 1, '18', 'Lane 1', 24.9265, 67.1021, 1000, 8, 8, true],
  ['Zain Abbas', 1, '26', 'Lane 2', 24.9271, 67.1017, 1500, 11, 7, true],
  ['Mariam Yousuf', 1, '11', 'Lane 3', 24.9277, 67.1024, 1000, 10, 9, true],
  ['Bilal Sheikh', 1, '40', 'Lane 2', 24.9269, 67.1029, 2000, 15, 6, true],
  ['Ayesha Siddiqui', 1, '2', 'Lane 5', 24.9284, 67.1019, 500, 6, 4, true],
];
const JITTER = [0, 1, 0, -1, 0, 0, 1, -1];

const point = (lat, lng) => ({ type: 'Point', coordinates: [lng, lat] });
const id = () => new mongoose.Types.ObjectId();
const emailFor = (name) => `${name.split(' ')[0].toLowerCase()}@example.com`;
const phoneFor = (n) => `+92300555${String(n).padStart(4, '0')}`;

const box = ([west, south, east, north]) => ({
  type: 'Polygon',
  coordinates: [
    [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ],
  ],
});

async function addPeople(time) {
  const joined = new Date(time.getTime() - (MONTHS_OF_HISTORY * 30 + 15) * DAY_MS);
  const areas = await Area.insertMany(
    AREAS.map((a) => ({ name: a.name, city: 'Karachi', polygon: box(a.box) })),
  );
  const account = (email, role, name, phone) => ({
    _id: id(),
    email,
    role,
    name,
    phone,
    emailVerifiedAt: joined,
    createdAt: joined,
  });
  const admin = account('admin@example.com', 'admin', 'Paani Support');
  const ownerUser = account('owner@example.com', 'owner', 'Bilal Khan', phoneFor(9001));
  const newOwnerUser = account('newowner@example.com', 'owner');
  const owner = {
    _id: id(),
    userId: ownerUser._id,
    businessName: 'Al-Noor Water Tankers',
    status: 'active',
    areaIds: areas.map((a) => a._id),
    capacityGallons: CAPACITY,
    minTripGallons: 2000,
    inviteToken: randomToken(),
    verifiedAt: joined,
    createdAt: joined,
  };
  const newOwner = {
    userId: newOwnerUser._id,
    businessName: 'Karachi Sweet Water',
    status: 'invited',
    areaIds: [],
    inviteToken: randomToken(),
  };
  const homes = HOMES.map(
    ([name, area, houseNo, lane, lat, lng, gallons, cycle, since, consent], i) => {
      const user = account(emailFor(name), 'customer', name, phoneFor(i + 1));
      const [profileId, homeId] = [id(), id()];
      return {
        user,
        gallons,
        cycle,
        since,
        profile: {
          _id: profileId,
          userId: user._id,
          defaultHomeId: homeId,
          remindersEnabled: consent,
        },
        home: {
          _id: homeId,
          customerId: profileId,
          areaId: areas[area]._id,
          houseNo,
          lane,
          type: 'house',
          tankGallons: gallons > 1000 ? 2000 : 1000,
          location: point(lat, lng),
          ownerId: owner._id,
          emailConsent: consent,
        },
      };
    },
  );
  await User.insertMany([admin, ownerUser, newOwnerUser, ...homes.map((h) => h.user)]);
  await Owner.insertMany([owner, newOwner]);
  const tanker = await Tanker.create({
    ownerId: owner._id,
    vehicleNo: 'JZ-4821',
    capacityGallons: CAPACITY,
    waterSource: 'NIPA hydrant',
    waterSourceLocation: point(24.9178, 67.0972),
  });
  const { officialRate1000 } = await getSettings();
  await PriceList.create({
    ownerId: owner._id,
    ...PRICES,
    effectiveFrom: joined,
    officialRef1000: officialRate1000,
  });
  await CustomerProfile.insertMany(homes.map((h) => h.profile));
  await Home.insertMany(homes.map((h) => h.home));
  await Consent.insertMany(
    homes
      .filter((h) => h.home.emailConsent)
      .flatMap((h) =>
        ['reminders', 'neighbour_alerts'].map((scope) => ({
          userId: h.user._id,
          scope,
          action: 'opt_in',
          source: 'signup',
          text: CONSENT_TEXT,
          at: joined,
        })),
      ),
  );
  return { owner, tanker, homes, officialRate1000 };
}

/** Past refills, grouped into trips by day and area the way pooling would have done it. */
function pastTrips(homes, time) {
  const first = time.getTime() - MONTHS_OF_HISTORY * 30 * DAY_MS;
  const groups = new Map();
  homes.forEach((home, h) => {
    let at = time.getTime() - home.since * DAY_MS;
    for (let n = 0; at > first; n += 1) {
      const key = `${localDayKey(new Date(at))}:${home.home.areaId}`;
      const trips = groups.get(key) ?? [];
      const load = (trip) => trip.reduce((sum, m) => sum + m.gallons, 0);
      const free = trips.find((t) => load(t) + home.gallons <= CAPACITY);
      if (free) free.push(home);
      else trips.push([home]);
      groups.set(key, trips);
      at -= (home.cycle + JITTER[(n + h) % JITTER.length]) * DAY_MS;
    }
  });
  return [...groups].flatMap(([key, trips]) =>
    trips.map((members, i) => {
      const noon = new Date(`${key.slice(0, 10)}T07:00:00Z`);
      return { members, start: atLocalHour(noon, 10 + 2 * i) };
    }),
  );
}

async function addHistory({ owner, tanker, homes, officialRate1000 }, time) {
  const rows = {
    pools: [],
    orders: [],
    trips: [],
    stops: [],
    confirmations: [],
    payments: [],
    ratings: [],
    disputes: [],
  };
  const past = pastTrips(homes, time).sort((a, b) => a.start - b.start);
  // The newest trip that is at least two days old carries one open short-delivery report.
  const flagged = past.findLast((t) => t.start < time.getTime() - 2 * DAY_MS);
  const year = localDayKey(time).slice(2, 4);
  let serial = 0;
  for (const trip of past) {
    const { members, start } = trip;
    const end = new Date(start.getTime() + WINDOW_HOURS * HOUR_MS);
    const ordered = new Date(start.getTime() - 5 * HOUR_MS);
    const gallons = members.map((m) => m.gallons);
    const total = gallons.reduce((a, b) => a + b, 0);
    const shares = splitDelivery(PRICES.deliveryCharge, gallons);
    const [poolId, tripId] = [id(), id()];
    const pooled = members.length > 1;
    let earnings = 0;
    const flags = [];
    members.forEach((m, i) => {
      const orderId = id();
      const deliveredAt = new Date(start.getTime() + (20 + 25 * i) * MINUTE_MS);
      const confirmedAt = new Date(deliveredAt.getTime() + 20 * MINUTE_MS);
      const amount = waterCost(m.gallons, PRICES.pricePer1000) + shares[i];
      const short = trip === flagged && i === 0;
      const received = short
        ? { received: 'less', receivedGallons: m.gallons * 0.8 }
        : { received: 'all' };
      const paid = amountAfterDelivery({ total: amount, gallons: m.gallons, ...received });
      earnings += paid;
      serial += 1;
      rows.orders.push({
        _id: orderId,
        number: `PA-${year}-${String(serial).padStart(6, '0')}`,
        customerId: m.profile._id,
        homeId: m.home._id,
        ownerId: owner._id,
        poolId,
        gallons: m.gallons,
        windowStart: start,
        windowEnd: end,
        mode: pooled ? 'pool' : 'solo',
        source: 'web',
        status: 'confirmed',
        quote: quoteOrder({
          gallons: m.gallons,
          ...PRICES,
          officialRate1000,
          otherGallons: gallons.filter((_, j) => j !== i),
        }),
        deliveryShare: shares[i],
        total: amount,
        finalAmount: paid,
        deliveredGallons: received.receivedGallons ?? m.gallons,
        deliveredAt,
        codeHash: hashDeliveryCode(orderId, deliveryCodeFor(orderId)),
        timeline: [
          { status: 'requested', at: ordered, by: 'customer' },
          { status: 'accepted', at: new Date(ordered.getTime() + HOUR_MS), by: 'owner' },
          { status: 'en_route', at: start, by: 'owner' },
          { status: 'delivered', at: deliveredAt, by: 'owner' },
          { status: 'confirmed', at: confirmedAt, by: 'customer' },
        ],
        createdAt: ordered,
      });
      rows.stops.push({
        tripId,
        orderId,
        sequence: i + 1,
        status: 'delivered',
        arrivedAt: new Date(deliveredAt.getTime() - 15 * MINUTE_MS),
        fillingAt: new Date(deliveredAt.getTime() - 12 * MINUTE_MS),
        deliveredAt,
        gallons: m.gallons,
        cashDue: amount,
        distanceM: i ? 90 : 900,
      });
      rows.confirmations.push({ orderId, ...received, confirmedAt, source: 'web' });
      rows.payments.push({
        orderId,
        amount: paid,
        status: short ? 'adjusted' : 'collected',
        collectedAt: deliveredAt,
        adjustmentReason: short ? 'Short delivery' : undefined,
      });
      if (short) {
        flags.push({ orderId, type: 'short', at: confirmedAt });
        rows.disputes.push({
          orderId,
          tripId,
          ownerId: owner._id,
          raisedBy: 'customer',
          reason: 'short',
          claimedGallons: received.receivedGallons,
          note: 'The tank was not full.',
          createdAt: confirmedAt,
        });
      } else {
        rows.ratings.push({
          orderId,
          ownerId: owner._id,
          customerId: m.profile._id,
          stars: serial % 4 ? 5 : 4,
          createdAt: confirmedAt,
        });
      }
    });
    rows.pools.push({
      _id: poolId,
      ownerId: owner._id,
      areaId: members[0].home.areaId,
      anchorLocation: members[0].home.location,
      windowStart: start,
      windowEnd: end,
      capacityGallons: CAPACITY,
      filledGallons: total,
      private: !pooled,
      status: 'accepted',
      cutoffAt: new Date(start.getTime() - 2 * HOUR_MS),
      lockedAt: ordered,
      ...PRICES,
      officialRate1000,
      tripId,
      createdAt: ordered,
    });
    rows.trips.push({
      _id: tripId,
      ownerId: owner._id,
      tankerId: tanker._id,
      poolId,
      status: 'completed',
      windowStart: start,
      windowEnd: end,
      totalGallons: total,
      earnings,
      startedAt: start,
      completedAt: rows.stops.at(-1).deliveredAt,
      flags,
      createdAt: ordered,
    });
  }
  await Promise.all([
    Pool.insertMany(rows.pools),
    Order.insertMany(rows.orders),
    Trip.insertMany(rows.trips),
    TripStop.insertMany(rows.stops),
    DeliveryConfirmation.insertMany(rows.confirmations),
    Payment.insertMany(rows.payments),
    Rating.insertMany(rows.ratings),
    Dispute.insertMany(rows.disputes),
    Counter.create({ _id: `order-${year}`, value: serial }),
  ]);
  const stars = rows.ratings.map((r) => r.stars);
  await Owner.updateOne(
    { _id: owner._id },
    { ratingAvg: stars.reduce((a, b) => a + b, 0) / stars.length, ratingCount: stars.length },
  );
  await rebuildAllStats();
  return past.length;
}

/** Live orders, placed the same way a customer would place them. */
async function addOpenPools(homes, time) {
  const windows = upcomingWindows(time, windowLeadMs(await getSettings()));
  const by = (name) => homes.find((h) => h.user.name === name);
  const plan = [
    ['Sana Malik', windows[1], 'pool'],
    ['Fatima Noor', windows[1], 'pool'],
    ['Rabia Aslam', windows[2], 'pool'],
    ['Imran Qureshi', windows[2], 'solo'],
  ];
  for (const [name, window, mode] of plan) {
    const { user, home, gallons } = by(name);
    await placeOrder({
      user: await User.findById(user._id).lean(),
      input: { homeId: String(home._id), gallons, windowStart: window.start, mode },
      source: 'web',
    });
  }
  // Alerts go out in the background, and the seed closes the database when it is done.
  await settled();
  return plan.length;
}

/** Fills an empty database with the demo from the spec. */
export async function buildDemo() {
  const time = now();
  const people = await addPeople(time);
  const finishedTrips = await addHistory(people, time);
  const openOrders = await addOpenPools(people.homes, time);
  return {
    homes: people.homes.length,
    finishedTrips,
    openOrders,
    logins: [
      ['Admin', 'admin@example.com'],
      ['Owner, set up', 'owner@example.com'],
      ['Owner, not set up yet', 'newowner@example.com'],
      ...people.homes.map(({ user, home }) => [
        `Customer, House ${home.houseNo}, ${home.lane}`,
        user.email,
      ]),
    ],
  };
}
