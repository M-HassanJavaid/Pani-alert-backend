import { now } from '../../lib/clock.js';
import { logger } from '../../lib/logger.js';
import { publish } from '../../lib/live.js';
import { getSettings } from '../../lib/settings.js';
import { CustomerProfile } from '../../models/people.js';
import { Order, Pool, Trip } from '../../models/orders.js';
import { EmailMessage } from '../../models/system.js';
import { nextAllowed } from '../../rules/quietHours.js';
import { ACTIVE_ORDER_STATUSES, DAY_MS, HOUR_MS, startOfLocalDay } from '../../shared/index.js';
import { composeEmail } from './layout.js';
import { renderTemplate } from './templates.js';

const MAX_ATTEMPTS = 5;
const LEASE_MS = 60_000;
/** Messages that need consent, wait for quiet hours to end, and count towards daily caps. */
const OPTIONAL = ['neighbour_alert', 'reminder'];
const QUIET = [...OPTIONAL, 'owner_forecast'];

/** How many of this template's messages `to` already has on the day `when` falls in. */
const countOnDay = (to, when, filter) => {
  const from = startOfLocalDay(when);
  return EmailMessage.countDocuments({
    to,
    status: { $ne: 'failed' },
    sendAfter: { $gte: from, $lt: new Date(from.getTime() + DAY_MS) },
    ...filter,
  });
};

/**
 * Adds a message to the outbox. The worker sends it. Pass `session` to make it part of a
 * transaction. A repeated `dedupeKey` changes nothing.
 * @param {{ to: string, userId?: any, purpose: string, template: string, vars?: object, dedupeKey: string,
 *   refs?: object, prompt?: { kind: string, data?: object }, notBefore?: Date }} message
 * @returns {Promise<{ queued: boolean, sendAfter: Date, reason?: string }>}
 */
export async function enqueueEmail(message, session) {
  const {
    to,
    userId,
    purpose,
    template,
    vars = {},
    dedupeKey,
    refs = {},
    prompt,
    notBefore,
  } = message;
  const settings = await getSettings();
  const time = now();
  let sendAfter = notBefore && notBefore > time ? notBefore : time;
  if (QUIET.includes(purpose)) sendAfter = nextAllowed(sendAfter, settings.quietHours);

  if (OPTIONAL.includes(purpose)) {
    const caps = [[{ purpose: { $in: OPTIONAL } }, settings.optionalEmailsPerDay]];
    if (purpose === 'neighbour_alert') caps.push([{ purpose }, settings.neighbourAlertsPerDay]);
    if (template === 'slot_offer')
      caps.push([{ templateKey: template }, settings.slotOffersPerDay]);
    for (const [filter, max] of caps) {
      if ((await countOnDay(to, sendAfter, filter)) >= max)
        return { queued: false, sendAfter, reason: 'daily_cap' };
    }
  }

  const { subject, body, buttons, version } = await renderTemplate(template, vars, refs);
  const doc = {
    to,
    userId,
    purpose,
    templateKey: template,
    templateVersion: version,
    subject,
    body,
    buttons,
    status: 'queued',
    refs,
    sendAfter,
    attempts: 0,
    ...(prompt && {
      promptKind: prompt.kind,
      promptData: prompt.data,
      expectsReplyUntil: new Date(sendAfter.getTime() + settings.promptHours * HOUR_MS),
    }),
  };
  // An upsert, not an insert: a duplicate key error would abort the surrounding transaction.
  const res = await EmailMessage.updateOne(
    { dedupeKey },
    { $setOnInsert: doc },
    { upsert: true, session },
  );
  return {
    queued: res.upsertedCount === 1,
    sendAfter,
    reason: res.upsertedCount ? undefined : 'duplicate',
  };
}

/** Stops queued reminders and alerts for someone who has just opted out. */
export const cancelOptionalEmails = (userId) =>
  EmailMessage.updateMany(
    { userId, status: 'queued', purpose: { $in: OPTIONAL } },
    { status: 'failed', error: 'Not sent: opted out' },
  );

/** Things can change while a message waits for morning, so look again just before sending. */
async function reasonNotToSend(msg) {
  if (OPTIONAL.includes(msg.purpose)) {
    const profile = await CustomerProfile.findOne({ userId: msg.userId }).lean();
    if (!profile?.remindersEnabled) return 'opted out';
  }
  if (msg.purpose === 'neighbour_alert') {
    const pool = await Pool.findById(msg.refs.poolId).lean();
    if (
      msg.templateKey === 'neighbour_alert_pool' &&
      (pool?.status !== 'open' || pool.cutoffAt <= now())
    )
      return 'trip closed';
    if (!pool || ['cancelled', 'declined', 'expired'].includes(pool.status)) return 'trip closed';
    const trip = pool.tripId && (await Trip.findById(pool.tripId).lean());
    if (pool.windowEnd <= now() || ['completed', 'aborted'].includes(trip?.status))
      return 'trip closed';
    const { homeId } = msg.refs;
    if (await Order.exists({ homeId, status: { $in: ACTIVE_ORDER_STATUSES } }))
      return 'already has an order';
  }
  return null;
}

/** Hides the code once it is no longer needed for sending. */
const redactOtp = (body) => body.replace(/\d{6}/, '******');

/**
 * Sends the next due message.
 * @returns {Promise<boolean>} false when nothing was due
 */
export async function sendNext(provider) {
  const time = now();
  const msg = await EmailMessage.findOneAndUpdate(
    {
      status: 'queued',
      sendAfter: { $lte: time },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: time } }],
    },
    { $set: { leaseUntil: new Date(time.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    { sort: { sendAfter: 1 }, returnDocument: 'after' },
  ).lean();
  if (!msg) return false;

  const mine = { _id: msg._id, status: 'queued', attempts: msg.attempts };
  const skip = await reasonNotToSend(msg);
  if (skip) {
    await EmailMessage.updateOne(mine, { status: 'failed', error: `Not sent: ${skip}` });
    return true;
  }
  try {
    const { providerId } = await provider.send(
      msg.to,
      composeEmail(msg, { optional: OPTIONAL.includes(msg.purpose) }),
      {
        id: msg.resentAt ? `${msg._id}-${msg.resentAt.getTime()}` : String(msg._id),
        purpose: msg.purpose,
      },
    );
    await EmailMessage.updateOne(mine, {
      $set: {
        status: 'sent',
        providerId,
        sentAt: now(),
        ...(msg.purpose === 'otp' && { body: redactOtp(msg.body) }),
      },
      $unset: { leaseUntil: 1, error: 1 },
    });
    if (msg.userId) await publish(`user:${msg.userId}`, 'email');
  } catch (err) {
    const last = err.permanent || msg.attempts >= MAX_ATTEMPTS;
    logger.warn({ err, emailId: msg._id, attempt: msg.attempts, last }, 'email send failed');
    await EmailMessage.updateOne(mine, {
      $set: {
        status: last ? 'failed' : 'queued',
        error: err.message,
        sendAfter: new Date(time.getTime() + 15_000 * 2 ** msg.attempts),
      },
      $unset: { leaseUntil: 1 },
    });
  }
  return true;
}

/** Sends everything due now. */
export async function drainOutbox(provider) {
  let sent = 0;
  while (await sendNext(provider)) sent += 1;
  return sent;
}
