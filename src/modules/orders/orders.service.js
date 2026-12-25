import mongoose from 'mongoose';
import { now } from '../../lib/clock.js';
import { deliveryCodeFor, hashDeliveryCode } from '../../lib/crypto.js';
import { transact } from '../../lib/db.js';
import { AppError, notFound } from '../../lib/errors.js';
import { later } from '../../lib/later.js';
import { publish } from '../../lib/live.js';
import { track } from '../../lib/logger.js';
import { getSettings, windowLeadMs } from '../../lib/settings.js';
import { Order, Pool, Trip, TripStop } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { Area, CustomerProfile, User } from '../../models/people.js';
import { Counter } from '../../models/system.js';
import { canStartPool, cutoffFor, isJoinable } from '../../rules/pool.js';
import { distanceM } from '../../rules/geo.js';
import { quoteOrder } from '../../rules/pricing.js';
import {
  ACTIVE_ORDER_STATUSES,
  POOL_MAX_ORDER_GALLONS,
  bookableWindow,
  canPool,
  formatGallons,
  formatHome,
  formatNumber,
  formatWindow,
  localDayKey,
  upcomingWindows,
} from '../../shared/index.js';
import { ownHome } from '../homes/homes.service.js';
import { activeTanker, currentPrice } from '../owners/owners.service.js';
import { enqueueEmail } from '../email/outbox.js';
import { notify } from '../system/audit.js';
import { sendNeighbourAlerts } from './alerts.js';
import { orderChannel, orderRefs, orderVars, ownerChannel, siteUrl } from './messages.js';
import { activeMembers, findPool, leavePool, repricePool, reserveSpace } from './pools.service.js';

const stamp = (status, by) => ({ status, at: now(), by });

async function nextNumber() {
  const year = localDayKey(now()).slice(2, 4);
  const { value } = await Counter.findOneAndUpdate(
    { _id: `order-${year}` },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return `PA-${year}-${String(value).padStart(6, '0')}`;
}

/** The owner who would take this order, refusing with a clear reason when nobody can. */
async function availableOwner(ownerId, session) {
  const owner =
    ownerId &&
    (await Owner.findById(ownerId)
      .session(session ?? null)
      .lean());
  if (!owner || owner.status === 'invited')
    throw new AppError('ORDER_NO_OWNER', 'No tanker owner serves your area yet.');
  if (owner.status !== 'active')
    throw new AppError(
      'ORDER_OWNER_PAUSED',
      `${owner.businessName} is not taking requests right now.`,
    );
  return owner;
}

/** A pool this home may join by id: open, close enough, and in an area the owner serves. */
async function reachablePool(poolId, home, radiusM, session) {
  const pool = await Pool.findById(poolId)
    .session(session ?? null)
    .lean();
  if (!pool || pool.private) throw notFound('That trip');
  if (distanceM(pool.anchorLocation.coordinates, home.location.coordinates) > radiusM)
    throw new AppError('ORDER_POOL_TOO_FAR', 'That trip is too far from your home to join.');
  return pool;
}

/**
 * Works out owner, window, pool and price for an order without changing anything. Quoting and
 * placing both use it, so the preview always matches the result.
 */
async function planOrder(home, input, session) {
  const { gallons, poolId } = input;
  let { mode } = input;
  const settings = await getSettings();
  const time = now();
  if (mode === 'pool' && !canPool(gallons)) {
    const max = formatGallons(POOL_MAX_ORDER_GALLONS);
    throw new AppError('ORDER_JOIN_LIMIT', `Orders above ${max} cannot share a trip.`);
  }
  const chosen =
    poolId && mode === 'pool'
      ? await reachablePool(poolId, home, settings.poolRadiusM, session)
      : null;
  const owner = await availableOwner(chosen?.ownerId ?? home.ownerId, session);
  const window = chosen
    ? { start: chosen.windowStart, end: chosen.windowEnd }
    : bookableWindow(input.windowStart, time, windowLeadMs(settings));
  if (!window)
    throw new AppError(
      'ORDER_WINDOW_CLOSED',
      'That delivery window is no longer available. Choose another.',
    );

  let pool = chosen;
  if (chosen && !isJoinable(chosen, gallons, time)) {
    const open = chosen.status === 'open' && chosen.cutoffAt > time;
    throw open
      ? new AppError('ORDER_POOL_FULL', 'That trip is full.')
      : new AppError('ORDER_POOL_CLOSED', 'That trip is no longer taking orders.');
  }
  if (!pool && mode === 'pool') {
    pool = await findPool(
      {
        ownerId: owner._id,
        windowStart: window.start,
        location: home.location,
        gallons,
        radiusM: settings.poolRadiusM,
      },
      session,
    );
  }
  if (!pool && mode === 'pool') {
    const cutoffAt = cutoffFor(window.start, settings.poolCutoffMinutes);
    if (!canStartPool(cutoffAt, time, settings.quietHours)) {
      // An offer in an email has no other choice to make, and alone the price is the same.
      if (!input.soloIfAlone)
        throw new AppError(
          'ORDER_SHARE_TOO_LATE',
          'Neighbours would not hear about this trip in time. Choose Solo or a later time.',
        );
      mode = 'solo';
    }
  }
  const members = pool ? await activeMembers(pool._id, session) : [];
  // An existing pool keeps the prices it opened with.
  let prices = pool;
  let capacityGallons = pool?.capacityGallons;
  if (!pool) {
    const [tanker, list] = await Promise.all([
      activeTanker(owner._id, session),
      currentPrice(owner._id, session),
    ]);
    if (!tanker || !list)
      throw new AppError('ORDER_NO_OWNER', 'No tanker owner serves your area yet.');
    prices = { ...list, officialRate1000: settings.officialRate1000 };
    capacityGallons = tanker.capacityGallons;
    if (gallons > capacityGallons)
      throw new AppError(
        'ORDER_TOO_LARGE',
        `This tanker carries ${formatGallons(capacityGallons)}. Choose a smaller order.`,
      );
  }
  const { pricePer1000, deliveryCharge, officialRate1000 } = prices;
  const quote = quoteOrder({
    gallons,
    pricePer1000,
    deliveryCharge,
    officialRate1000,
    otherGallons: members.map((m) => m.gallons),
  });
  return { owner, window, mode, pool, quote, capacityGallons, members, settings, officialRate1000 };
}

export async function quoteForCustomer(user, input) {
  const { home } = await ownHome(user, input.homeId);
  const plan = await planOrder(home, input);
  return {
    ...plan.quote,
    windowStart: plan.window.start,
    windowEnd: plan.window.end,
    ownerName: plan.owner.businessName,
    joinsExisting: Boolean(plan.pool),
    neighbours: plan.members.length,
  };
}

/** What the order form needs: windows, owner, and whether ordering is possible. */
export async function orderOptions(user, { homeId, poolId }) {
  const { home } = await ownHome(user, homeId);
  const settings = await getSettings();
  const joining = poolId
    ? await reachablePool(poolId, home, settings.poolRadiusM).catch((err) => {
        if (err instanceof AppError) return null;
        throw err;
      })
    : null;
  const ownerId = joining?.ownerId ?? home.ownerId;
  const [owner, tanker, active] = await Promise.all([
    ownerId && Owner.findById(ownerId).lean(),
    ownerId && activeTanker(ownerId),
    Order.findOne({ homeId, status: { $in: ACTIVE_ORDER_STATUSES } }).lean(),
  ]);
  const windows = upcomingWindows(now(), windowLeadMs(settings));
  const usable = joining && joining.status === 'open' && joining.cutoffAt > now();
  if (usable && !windows.some((w) => +w.start === +joining.windowStart))
    windows.push({ start: joining.windowStart, end: joining.windowEnd });
  return {
    windows,
    ownerName: owner && owner.status !== 'invited' ? owner.businessName : null,
    takingOrders: owner?.status === 'active',
    capacityGallons: tanker?.capacityGallons ?? null,
    activeOrderId: active?._id ?? null,
    pool: poolId
      ? usable
        ? {
            id: joining._id,
            windowStart: joining.windowStart,
            filledGallons: joining.filledGallons,
            capacityGallons: joining.capacityGallons,
          }
        : null
      : undefined,
  };
}

const activeExists = () => new AppError('ORDER_ACTIVE_EXISTS', 'You already have an active order.');

const newPool = (plan, home, isPrivate) => ({
  ownerId: plan.owner._id,
  areaId: home.areaId._id ?? home.areaId,
  anchorLocation: home.location,
  windowStart: plan.window.start,
  windowEnd: plan.window.end,
  capacityGallons: plan.capacityGallons,
  private: isPrivate,
  cutoffAt: cutoffFor(plan.window.start, plan.settings.poolCutoffMinutes),
  pricePer1000: plan.quote.pricePer1000,
  deliveryCharge: plan.quote.deliveryCharge,
  officialRate1000: plan.officialRate1000,
});

/** A private or already full pool has nothing to wait for, so the owner's clock starts at once. */
const openPool = async (fields, gallons, session) => {
  const closed = fields.private || gallons >= fields.capacityGallons;
  const [pool] = await Pool.create(
    [
      {
        ...fields,
        filledGallons: gallons,
        status: closed ? 'locked' : 'open',
        lockedAt: closed ? now() : undefined,
      },
    ],
    { session },
  );
  return pool.toObject();
};

/** Tells the owner once per pool, so a busy pool does not mean an email per home. */
async function tellOwner({ owner, pool, order, homes }, session) {
  const [user, area] = await Promise.all([
    User.findById(owner.userId).session(session).lean(),
    Area.findById(pool.areaId).session(session).lean(),
  ]);
  if (!owner.notify.emailNewRequest) return;
  await enqueueEmail(
    {
      to: user.email,
      userId: user._id,
      purpose: 'owner_alert',
      template: 'owner_new_request',
      vars: {
        area: area.name,
        gal: formatNumber(pool.filledGallons),
        window: formatWindow(pool.windowStart, pool.windowEnd),
        homes,
      },
      dedupeKey: `pool:${pool._id}:owner`,
      refs: { orderId: order._id, poolId: pool._id },
    },
    session,
  );
}

/** Tells homes already in the trip that sharing just made it cheaper (spec 5.2). */
async function tellPriceDropped(changes, session) {
  for (const { order, total } of changes) {
    const { userId: user } = await CustomerProfile.findById(order.customerId)
      .populate('userId')
      .session(session)
      .lean();
    await enqueueEmail(
      {
        to: user.email,
        userId: user._id,
        purpose: 'order_update',
        template: 'price_dropped',
        vars: { ...orderVars({ ...order, total }), before: orderVars(order).amount },
        dedupeKey: `order:${order._id}:price:${total}`,
        refs: orderRefs(order),
      },
      session,
    );
  }
}

/** Lets every screen that shows this pool know it changed. */
export async function publishPool(pool) {
  const ids = await Order.find({ poolId: pool._id }).distinct('_id');
  await Promise.all(ids.map((id) => publish(orderChannel(id), 'changed')));
  await publish(ownerChannel(pool.ownerId), 'requests');
}

/**
 * Places an order (spec 11.5). The website and email links both come through here.
 * @param {{ user: any, input: object, source: 'web' | 'email', confirmation?: (order: any, neighbours: number) => { template: string, vars: object } }} request
 *   `confirmation` replaces the standard "we got your order" email.
 */
export async function placeOrder({ user, input, source, confirmation }) {
  const number = await nextNumber();
  const placed = await transact(async (tx) => {
    const { session } = tx;
    const { home, profile } = await ownHome(user, input.homeId, session);
    if (
      await Order.exists({ homeId: home._id, status: { $in: ACTIVE_ORDER_STATUSES } }).session(
        session,
      )
    )
      throw activeExists();
    const plan = await planOrder(home, input, session);
    const { quote, window, owner } = plan;
    if (input.expectedTotal !== undefined && quote.total > input.expectedTotal)
      throw new AppError(
        'ORDER_PRICE_CHANGED',
        'The price has changed. Please check the new total.',
        { quote },
      );

    const pool = plan.pool
      ? await reserveSpace(plan.pool._id, input.gallons, session)
      : await openPool(newPool(plan, home, plan.mode === 'solo'), input.gallons, session);

    const _id = new mongoose.Types.ObjectId();
    const [created] = await Order.create(
      [
        {
          _id,
          number,
          customerId: profile._id,
          homeId: home._id,
          ownerId: owner._id,
          poolId: pool._id,
          gallons: input.gallons,
          windowStart: window.start,
          windowEnd: window.end,
          mode: plan.mode,
          source,
          status: 'requested',
          quote,
          deliveryShare: quote.deliveryShare,
          total: quote.total,
          codeHash: hashDeliveryCode(_id, deliveryCodeFor(_id)),
          timeline: [stamp('requested', 'customer')],
        },
      ],
      { session },
    );
    const order = created.toObject();
    if (plan.pool) {
      const changes = await repricePool(pool, session);
      // The new order starts at its final price, so it is never among the lowered ones.
      await tellPriceDropped(changes, session);
    }

    const message = confirmation?.(order, plan.members.length) ?? {
      template: 'order_received',
      vars: {},
    };
    await enqueueEmail(
      {
        to: user.email,
        userId: user._id,
        purpose: 'order_update',
        ...message,
        vars: { ...orderVars(order), ...message.vars },
        dedupeKey: `order:${order._id}:received`,
        refs: orderRefs(order),
      },
      session,
    );
    await tellOwner({ owner, pool, order, homes: plan.members.length + 1 }, session);
    return { order, pool, home, owner, joined: Boolean(plan.pool) };
  }).catch((err) => {
    // The unique index catches two orders placed at the same moment.
    if (err.code === 11000 && err.keyPattern?.homeId) throw activeExists();
    throw err;
  });

  const { order, pool, home, owner, joined } = placed;
  track('order_placed', { orderId: order._id, mode: order.mode, source, gallons: order.gallons });
  if (joined)
    track(source === 'web' ? 'pool_joined_web' : 'pool_joined_email', { orderId: order._id });
  // The order is saved, so nobody waits for the rest. A job repeats alerts that did not go out.
  later('tell people about an order', async () => {
    await notify(
      owner.userId,
      joined ? 'joined' : 'new_request',
      joined ? 'A neighbour joined a trip' : 'New request',
      `${formatHome(home)}: ${formatGallons(order.gallons)}, ${formatWindow(order.windowStart, order.windowEnd)}`,
      '/o/requests',
    );
    await sendNeighbourAlerts(order._id);
    await publishPool(pool);
  });
  return order;
}

/** The customer's own order. Someone else's looks like it does not exist. */
export async function ownOrder(user, orderId, session) {
  const order = await Order.findById(orderId)
    .session(session ?? null)
    .populate([{ path: 'homeId', populate: 'areaId' }, 'customerId'])
    .lean();
  if (!order || !order.customerId.userId.equals(user._id)) throw notFound('That order');
  return {
    ...order,
    home: order.homeId,
    homeId: order.homeId._id,
    customerId: order.customerId._id,
  };
}

export async function cancelOrder(user, orderId) {
  const { pool, order } = await transact(async ({ session }) => {
    const current = await ownOrder(user, orderId, session);
    const cancelled = await Order.findOneAndUpdate(
      { _id: orderId, status: { $in: ['requested', 'accepted'] } },
      {
        status: 'cancelled',
        cancelReason: 'Cancelled by customer',
        $push: { timeline: stamp('cancelled', 'customer') },
      },
      { returnDocument: 'after', session },
    ).lean();
    if (!cancelled) {
      const message =
        current.status === 'en_route'
          ? 'The tanker is already on the way, so this order cannot be cancelled.'
          : 'This order cannot be cancelled any more.';
      throw new AppError('ORDER_NOT_CANCELLABLE', message);
    }
    const left = await leavePool(cancelled, session);
    if (current.status === 'accepted') await removeFromTrip(cancelled, session);
    return { pool: left, order: current };
  });
  const owner = await Owner.findById(order.ownerId).lean();
  await notify(
    owner.userId,
    'cancelled',
    'Order cancelled',
    `${formatHome(order.home)}: ${formatGallons(order.gallons)}`,
    '/o/requests',
  );
  await publishPool(pool);
}

/** Takes a cancelled order off a trip that has not left yet. An empty trip is aborted. */
async function removeFromTrip(order, session) {
  const stop = await TripStop.findOneAndUpdate(
    { orderId: order._id },
    { status: 'skipped', skipReason: 'Cancelled by customer' },
    { session },
  ).lean();
  const trip = await Trip.findOneAndUpdate(
    { _id: stop.tripId, status: 'scheduled' },
    { $inc: { totalGallons: -order.gallons } },
    { returnDocument: 'after', session },
  ).lean();
  if (!trip)
    throw new AppError(
      'ORDER_NOT_CANCELLABLE',
      'The tanker is already on the way, so this order cannot be cancelled.',
    );
  if (trip.totalGallons <= 0)
    await Trip.updateOne(
      { _id: trip._id },
      { status: 'aborted', abortReason: 'All orders were cancelled' },
      { session },
    );
}

/** Leaves the shared trip for a private one at the same time and price list (spec 7.9). */
export async function switchToSolo(user, orderId) {
  const { oldPool, newer } = await transact(async ({ session }) => {
    const order = await ownOrder(user, orderId, session);
    if (order.status !== 'requested' || order.mode !== 'pool')
      throw new AppError(
        'ORDER_NOT_SWITCHABLE',
        'Only a shared order that is still waiting can switch to solo.',
      );
    const before = await Pool.findOne({ _id: order.poolId, status: { $in: ['open', 'locked'] } })
      .session(session)
      .lean();
    if (!before)
      throw new AppError('ORDER_NOT_SWITCHABLE', 'The owner has already answered this request.');
    const left = await leavePool(order, session);
    const fields = {
      ownerId: before.ownerId,
      areaId: order.home.areaId._id,
      anchorLocation: order.home.location,
      windowStart: before.windowStart,
      windowEnd: before.windowEnd,
      capacityGallons: before.capacityGallons,
      private: true,
      cutoffAt: before.cutoffAt,
      pricePer1000: before.pricePer1000,
      deliveryCharge: before.deliveryCharge,
      officialRate1000: before.officialRate1000,
    };
    const created = await openPool(fields, order.gallons, session);
    const quote = quoteOrder({ gallons: order.gallons, ...before });
    const moved = await Order.updateOne(
      { _id: orderId, status: 'requested' },
      {
        poolId: created._id,
        mode: 'solo',
        quote,
        deliveryShare: quote.deliveryShare,
        total: quote.total,
      },
      { session },
    );
    if (!moved.modifiedCount)
      throw new AppError('ORDER_NOT_SWITCHABLE', 'This order has just changed. Please try again.');
    return { oldPool: left, newer: created };
  });
  await publishPool(oldPool);
  await publishPool(newer);
}

/** Link and ready-made text for the customer to send to a neighbour themselves. */
export async function invitation(user, poolId) {
  const pool = await Pool.findById(poolId).lean();
  const members = await Order.find({ poolId, status: 'requested' }).populate('customerId').lean();
  if (!pool || !members.some((o) => o.customerId.userId.equals(user._id)))
    throw notFound('That trip');
  if (pool.private || pool.status !== 'open' || pool.cutoffAt <= now())
    throw new AppError('ORDER_POOL_CLOSED', 'That trip is no longer taking orders.');
  const url = siteUrl(`/c/order?pool=${pool._id}`);
  return {
    url,
    text: `I ordered a water tanker for ${formatWindow(pool.windowStart, pool.windowEnd)}. Join the trip and we both pay less: ${url}`,
  };
}
