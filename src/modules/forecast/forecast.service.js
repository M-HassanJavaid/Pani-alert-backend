import { now } from '../../lib/clock.js';
import { AppError, notFound } from '../../lib/errors.js';
import { track } from '../../lib/logger.js';
import { getSettings, windowLeadMs } from '../../lib/settings.js';
import { Forecast, ForecastOutcome, HomeStats, Order } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { CustomerProfile, Home, User } from '../../models/people.js';
import { isQuiet, nextAllowed } from '../../rules/quietHours.js';
import { orderProbability, probabilityReason } from '../../rules/probability.js';
import { calendarDaysBetween, daysBetween, nextRefillAt } from '../../rules/refill.js';
import {
  ACTIVE_ORDER_STATUSES,
  DAY_MS,
  FULFILLED_ORDER_STATUSES,
  ORDER_GALLONS,
  atLocalHour,
  bookableWindow,
  formatHome,
  formatNumber,
  formatWeekday,
  formatWindow,
  localDayKey,
  startOfLocalDay,
  upcomingWindows,
} from '../../shared/index.js';
import { enqueueEmail } from '../email/outbox.js';
import { renderTemplate } from '../email/templates.js';
import { notify } from '../system/audit.js';

const OFFER_HOUR = 18;
const TOP_HOMES = 3;

/** Reminders are limited to one per refill cycle; a cycle starts at each delivery. */
export const cycleKey = (stats) => stats.lastDeliveryAt.toISOString();

/** The offered size closest to what this home usually takes. */
export const nearestOrderSize = (gallons, max = Infinity) =>
  ORDER_GALLONS.filter((g) => g <= max).reduce((best, g) =>
    Math.abs(g - gallons) < Math.abs(best - gallons) ? g : best,
  );

/**
 * The slot a reminder offers: 6 pm on the refill day, but at least tomorrow, or the first open
 * window when that is too far ahead.
 */
export function offeredWindow(time, refillAt, settings) {
  const tomorrow = new Date(time.getTime() + DAY_MS);
  const lead = windowLeadMs(settings);
  for (const day of [refillAt > tomorrow ? refillAt : tomorrow, tomorrow]) {
    const window = bookableWindow(atLocalHour(day, OFFER_HOUR), time, lead);
    if (window) return window;
  }
  return upcomingWindows(time, lead, 1)[0];
}

/** Statistics and chances for every home this owner has delivered to, likeliest first. */
export async function likelyOrders(owner, time = now()) {
  const stats = await HomeStats.find({ ownerId: owner._id })
    .populate({ path: 'homeId', populate: 'areaId' })
    .lean();
  const current = stats.filter((s) => s.homeId?.status === 'active');
  const homeIds = current.map((s) => s.homeId._id);
  const [open, today] = await Promise.all([
    Order.find({ homeId: { $in: homeIds }, status: { $in: ACTIVE_ORDER_STATUSES } }).distinct(
      'homeId',
    ),
    // Only this owner's deliveries: another owner's must not show through.
    Order.find({
      homeId: { $in: homeIds },
      ownerId: owner._id,
      status: { $in: FULFILLED_ORDER_STATUSES },
      deliveredAt: { $gte: startOfLocalDay(time) },
    }).distinct('homeId'),
  ]);
  const has = (list, id) => list.some((x) => x.equals(id));
  return current
    .map((s) => {
      const ordered = has(open, s.homeId._id);
      const orderedToday = ordered || has(today, s.homeId._id);
      return {
        stats: s,
        home: s.homeId,
        ordered,
        probability: orderProbability({
          daysSinceLast: daysBetween(s.lastDeliveryAt, time),
          cycleDays: s.cycleDays,
          gallons: s.history.map((h) => h.gallons),
          orderedToday,
        }),
        reason: probabilityReason(s, time, orderedToday),
        refillAt: nextRefillAt(s),
      };
    })
    .sort(
      (a, b) =>
        b.probability - a.probability || String(a.home._id).localeCompare(String(b.home._id)),
    );
}

const reminderStatus = ({ stats, home, ordered }) => {
  if (ordered) return 'ordered';
  if (!home.emailConsent) return 'opted_out';
  return stats.lastReminderCycleKey === cycleKey(stats) ? 'reminded' : 'not_sent';
};

const homeSummary = (item) => ({
  homeId: item.home._id,
  home: formatHome(item.home),
  area: { id: item.home.areaId._id, name: item.home.areaId.name },
  probability: item.probability,
  reason: item.reason,
  rough: item.stats.rough,
  cycleDays: item.stats.cycleDays,
  usualGallons: item.stats.usualGallons,
  reminder: reminderStatus(item),
});

/** `items` can be passed in by a caller that already has them. */
export async function forecastView(owner, threshold = owner.forecast.threshold, items = null) {
  items ??= await likelyOrders(owner);
  return {
    threshold,
    emailEnabled: owner.forecast.emailEnabled,
    items: items.filter((i) => i.probability >= threshold).map(homeSummary),
  };
}

/** What a reminder to this home would say. */
function reminderVars({ owner, stats, home, customerName, time, settings }) {
  const refillAt = nextRefillAt(stats);
  const window = offeredWindow(time, refillAt, settings);
  const gallons = nearestOrderSize(stats.usualGallons, owner.capacityGallons);
  const day = refillAt > time ? refillAt : time;
  return {
    window,
    gallons,
    vars: {
      name: customerName ?? 'neighbour',
      day: formatWeekday(day),
      days: Math.max(0, calendarDaysBetween(stats.lastDeliveryAt, time)),
      gal: formatNumber(gallons),
      window: formatWindow(window.start, window.end),
      owner: owner.businessName,
    },
    homeId: home._id,
  };
}

/** Homes due in the next four days; anything overdue is listed under today. */
export async function dueSoon(owner, { day, area }) {
  const time = now();
  const settings = await getSettings();
  const today = localDayKey(time);
  const items = (await likelyOrders(owner, time)).map((item) => {
    const key = localDayKey(item.refillAt);
    return { ...item, day: key < today ? today : key };
  });
  const days = [0, 1, 2, 3].map((n) => new Date(time.getTime() + n * DAY_MS));
  const inArea = (i) => !area || String(i.home.areaId._id) === area;
  const keys = days.map(localDayKey);
  const upcoming = items.filter((i) => keys.includes(i.day));
  const shown = upcoming.filter((i) => inArea(i) && (!day || i.day === day));
  const areas = new Map(upcoming.map((i) => [String(i.home.areaId._id), i.home.areaId.name]));
  const example = shown.find((i) => reminderStatus(i) === 'not_sent') ?? shown[0];
  let preview = null;
  if (example) {
    const profile = await CustomerProfile.findById(example.home.customerId)
      .populate('userId')
      .lean();
    const { vars } = reminderVars({
      owner,
      stats: example.stats,
      home: example.home,
      customerName: profile.userId.name?.split(' ')[0],
      time,
      settings,
    });
    preview = (await renderTemplate('refill_reminder', vars)).body;
  }
  const todayAtSeven = atLocalHour(time, 19);
  return {
    autoReminders: owner.autoReminders,
    nextAutoAt: todayAtSeven > time ? todayAtSeven : new Date(todayAtSeven.getTime() + DAY_MS),
    days: days.map((d, i) => ({
      key: keys[i],
      date: d,
      count: upcoming.filter((x) => inArea(x) && x.day === keys[i]).length,
    })),
    areas: [...areas].map(([id, name]) => ({ id, name })),
    homes: shown.map((i) => ({ ...homeSummary(i), day: i.day })),
    preview,
  };
}

/** Homes this owner may see: delivered to before, or with an open order now (spec 2.3). */
export async function visibleHome(owner, homeId) {
  const [stats, open] = await Promise.all([
    HomeStats.findOne({ ownerId: owner._id, homeId }).lean(),
    Order.findOne({ ownerId: owner._id, homeId, status: { $in: ACTIVE_ORDER_STATUSES } }).lean(),
  ]);
  if (!stats && !open) throw notFound('That home');
  const home = await Home.findById(homeId).populate('areaId').lean();
  return { home, stats, open };
}

const errors = {
  consent: () => new AppError('EMAIL_NO_CONSENT', 'This home has opted out of emails.'),
  sent: () =>
    new AppError('EMAIL_REMINDER_ALREADY_SENT', 'This home already got a reminder this cycle.'),
  active: () => new AppError('ORDER_ACTIVE_EXISTS', 'This home already has an active order.'),
  cap: () =>
    new AppError('EMAIL_DAILY_CAP', 'This home has had enough messages today. Try again tomorrow.'),
};

/** Sends one refill reminder, at most one per cycle. Throws an AppError when it is not allowed. */
export async function sendReminder(owner, homeId) {
  const { home, stats, open } = await visibleHome(owner, homeId);
  if (!stats) throw notFound('A delivery history for that home');
  const anyOpen = open ?? (await Order.exists({ homeId, status: { $in: ACTIVE_ORDER_STATUSES } }));
  if (anyOpen) throw errors.active();
  if (!home.emailConsent || home.status !== 'active') throw errors.consent();
  const key = cycleKey(stats);
  const time = now();
  // Claim the cycle first, so two clicks or two jobs cannot both send.
  const claimed = await HomeStats.updateOne(
    { _id: stats._id, lastReminderCycleKey: { $ne: key } },
    { lastReminderCycleKey: key, lastReminderAt: time },
  );
  if (!claimed.modifiedCount) throw errors.sent();
  const profile = await CustomerProfile.findById(home.customerId).populate('userId').lean();
  const settings = await getSettings();
  const { vars, window, gallons } = reminderVars({
    owner,
    stats,
    home,
    customerName: profile.userId.name?.split(' ')[0],
    time,
    settings,
  });
  const result = await enqueueEmail({
    to: profile.userId.email,
    userId: profile.userId._id,
    purpose: 'reminder',
    template: 'refill_reminder',
    vars,
    dedupeKey: `reminder:${owner._id}:${homeId}:${key}`,
    refs: { homeId },
    prompt: {
      kind: 'reminder',
      data: { gallons, windowStart: window.start, ownerId: String(owner._id) },
    },
  });
  if (!result.queued) {
    if (result.reason === 'daily_cap')
      await HomeStats.updateOne(
        { _id: stats._id },
        { $unset: { lastReminderCycleKey: 1, lastReminderAt: 1 } },
      );
    throw result.reason === 'daily_cap' ? errors.cap() : errors.sent();
  }
  track('reminder_sent', { ownerId: owner._id, homeId });
  return { sendAfter: result.sendAfter, queued: isQuiet(time, settings.quietHours) };
}

/** Sends to several homes and reports on each, so one opt-out does not stop the rest. */
export async function sendReminders(owner, homeIds) {
  const results = [];
  for (const homeId of new Set(homeIds)) {
    try {
      const { sendAfter, queued } = await sendReminder(owner, homeId);
      results.push({ homeId, sent: true, queuedUntil: queued ? sendAfter : null });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      results.push({ homeId, sent: false, code: err.code, message: err.message });
    }
  }
  const sent = results.filter((r) => r.sent);
  if (sent.length)
    await notify(
      owner.userId,
      'reminders',
      'Reminders sent',
      `${sent.length} ${sent.length === 1 ? 'home' : 'homes'}`,
      '/o/due',
    );
  return { sent: sent.length, queuedUntil: sent[0]?.queuedUntil ?? null, results };
}

/** Offers one home a specific slot; the customer books it by replying 1. */
export async function offerSlot(owner, homeId, windowStart) {
  const { home, stats, open } = await visibleHome(owner, homeId);
  if (open || (await Order.exists({ homeId, status: { $in: ACTIVE_ORDER_STATUSES } })))
    throw errors.active();
  if (!home.emailConsent || home.status !== 'active') throw errors.consent();
  const settings = await getSettings();
  const time = now();
  // The email may wait for morning, so the slot must still be bookable then.
  const window = bookableWindow(
    windowStart,
    nextAllowed(time, settings.quietHours),
    windowLeadMs(settings),
  );
  if (!window) throw new AppError('ORDER_WINDOW_CLOSED', 'That delivery window is not available.');
  const profile = await CustomerProfile.findById(home.customerId).populate('userId').lean();
  const gallons = nearestOrderSize(stats?.usualGallons ?? home.tankGallons, owner.capacityGallons);
  const result = await enqueueEmail({
    to: profile.userId.email,
    userId: profile.userId._id,
    purpose: 'reminder',
    template: 'slot_offer',
    vars: {
      owner: owner.businessName,
      window: formatWindow(window.start, window.end),
      gal: formatNumber(gallons),
    },
    dedupeKey: `slot:${owner._id}:${homeId}:${window.start.toISOString()}`,
    refs: { homeId },
    prompt: {
      kind: 'slot',
      data: { gallons, windowStart: window.start, ownerId: String(owner._id) },
    },
  });
  if (!result.queued) {
    if (result.reason === 'daily_cap') throw errors.cap();
    throw new AppError('EMAIL_ALREADY_SENT', 'You have already offered this slot.');
  }
  return { sendAfter: result.sendAfter };
}

/** The next evening slot, used for the "Offer Thursday 6-8 pm slot" button. */
export async function suggestedSlot() {
  const settings = await getSettings();
  const time = now();
  return offeredWindow(time, time, settings);
}

/** Computes and stores one owner's forecast and queues the email (spec 7.8). */
export async function runForecast(owner, { manual = false } = {}) {
  const time = now();
  const items = await likelyOrders(owner, time);
  const forecast = await Forecast.create({
    ownerId: owner._id,
    runAt: time,
    items: items.map((i) => ({
      homeId: i.home._id,
      probability: i.probability,
      reasonText: i.reason,
      rough: i.stats.rough,
    })),
  });
  const top = items.filter((i) => i.probability >= owner.forecast.threshold).slice(0, TOP_HOMES);
  if (!top.length || (!manual && !owner.forecast.emailEnabled))
    return { emailQueued: false, homes: top.length };
  const user = await User.findById(owner.userId).lean();
  const sendAt = atLocalHour(time, owner.forecast.sendHour);
  const { queued, sendAfter } = await enqueueEmail({
    to: user.email,
    userId: user._id,
    purpose: 'owner_forecast',
    template: 'owner_forecast',
    vars: { homes: top.map((i) => `${formatHome(i.home)} (${i.probability}%)`).join(', ') },
    // One nightly email a day; each press of the button is its own message.
    dedupeKey: manual ? `forecast:${forecast._id}` : `forecast:${owner._id}:${localDayKey(time)}`,
    notBefore: manual ? undefined : sendAt,
  });
  await Forecast.updateOne({ _id: forecast._id }, { emailSent: queued });
  if (queued) track('forecast_sent', { ownerId: owner._id, homes: top.length });
  return { emailQueued: queued, homes: top.length, sendAfter };
}

/** Job, 18:30: forecasts for every active owner. */
export async function nightlyForecasts() {
  const owners = await Owner.find({ status: 'active' }).lean();
  for (const owner of owners) await runForecast(owner);
  return { owners: owners.length };
}

/** Job, 19:00: reminders for homes expected to run low tomorrow or already due. */
export async function autoReminders(time) {
  const owners = await Owner.find({ status: 'active', autoReminders: true }).lean();
  const dayAfterTomorrow = new Date(startOfLocalDay(time).getTime() + 2 * DAY_MS);
  let sent = 0;
  for (const owner of owners) {
    const due = (await likelyOrders(owner, time)).filter(
      (i) => i.refillAt < dayAfterTomorrow && reminderStatus(i) === 'not_sent',
    );
    if (due.length)
      sent += (
        await sendReminders(
          owner,
          due.map((i) => i.home._id),
        )
      ).sent;
  }
  return { sent };
}

/** Job: records whether each predicted home really ordered within 24 hours. */
export async function labelOutcomes(time) {
  const from = new Date(time.getTime() - 3 * DAY_MS);
  const to = new Date(time.getTime() - DAY_MS);
  const forecasts = await Forecast.find({ runAt: { $gte: from, $lte: to } }).lean();
  let labelled = 0;
  for (const f of forecasts) {
    if (!f.items.length || (await ForecastOutcome.exists({ forecastId: f._id }))) continue;
    const ordered = await Order.find({
      homeId: { $in: f.items.map((i) => i.homeId) },
      createdAt: { $gt: f.runAt, $lte: new Date(f.runAt.getTime() + DAY_MS) },
    }).distinct('homeId');
    await ForecastOutcome.insertMany(
      f.items.map((i) => ({
        forecastId: f._id,
        homeId: i.homeId,
        predicted: i.probability,
        orderedWithin24h: ordered.some((id) => id.equals(i.homeId)),
      })),
    );
    labelled += f.items.length;
  }
  return { labelled };
}
