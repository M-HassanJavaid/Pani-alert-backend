import { now } from '../../lib/clock.js';
import { deliveryCodeFor, readLinkToken } from '../../lib/crypto.js';
import { AppError, notFound } from '../../lib/errors.js';
import { publish } from '../../lib/live.js';
import { track } from '../../lib/logger.js';
import { getSettings, windowLeadMs } from '../../lib/settings.js';
import { Pool } from '../../models/orders.js';
import { User } from '../../models/people.js';
import { EmailMessage } from '../../models/system.js';
import { JOIN_GALLONS, bookableWindow, canPool, upcomingWindows } from '../../shared/index.js';
import { updateConsent } from '../customers/consents.js';
import { placeOrder, quoteForCustomer } from '../orders/orders.service.js';

/** Which kinds of email each button belongs to. */
const KINDS = { order: ['reminder', 'slot'], join: ['join'] };

const badLink = () =>
  new AppError('LINK_INVALID', 'This link is not valid. Please sign in instead.');
const expired = () =>
  new AppError('OFFER_EXPIRED', 'This offer has expired. You can still order for another time.');

async function messageFrom(token, scope) {
  const id = readLinkToken(scope, token);
  const msg = id && (await EmailMessage.findById(id).lean());
  if (!msg) throw badLink();
  return msg;
}

/** The order a message offers, with the window it would really get now. Null when it is gone. */
async function offerOf(msg) {
  if (msg.expectsReplyUntil <= now()) return null;
  if (msg.promptKind === 'join') {
    const pool = await Pool.findById(msg.refs.poolId).lean();
    if (!pool || pool.status !== 'open' || pool.cutoffAt <= now()) return null;
    return {
      mode: 'pool',
      poolId: String(pool._id),
      gallons: JOIN_GALLONS,
      windowStart: pool.windowStart,
      windowEnd: pool.windowEnd,
    };
  }
  const { gallons, windowStart } = msg.promptData;
  const lead = windowLeadMs(await getSettings());
  const window =
    bookableWindow(new Date(windowStart), now(), lead) ?? upcomingWindows(now(), lead, 1)[0];
  return {
    mode: canPool(gallons) ? 'pool' : 'solo',
    soloIfAlone: true,
    gallons,
    windowStart: window.start,
    windowEnd: window.end,
  };
}

/** What the page behind an email button shows before anything happens. */
export async function previewLink(token) {
  const msg = await messageFrom(token, 'act');
  if (msg.promptUsedAt) return { state: 'used' };
  const offer = await offerOf(msg);
  if (!offer) return { state: 'expired' };
  try {
    const quote = await quoteForCustomer(
      { _id: msg.userId },
      { ...offer, homeId: msg.refs.homeId },
    );
    const { total, ownerName, windowStart, windowEnd } = quote;
    return {
      state: 'open',
      offer: { gallons: offer.gallons, total, ownerName, windowStart, windowEnd },
    };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { state: 'unavailable', message: err.message };
  }
}

/** Books what the message offered. It can be used once. */
async function accept(msg, action, expectedTotal) {
  if (!KINDS[action]?.includes(msg.promptKind)) throw badLink();
  const user = await User.findOne({ _id: msg.userId, status: 'active' }).lean();
  if (!user) throw badLink();
  if (msg.promptUsedAt)
    throw new AppError('OFFER_USED', 'You have already used this link to order.');
  const offer = await offerOf(msg);
  if (!offer) throw expired();
  const claimed = await EmailMessage.updateOne(
    { _id: msg._id, promptUsedAt: null },
    { promptUsedAt: now() },
  );
  if (!claimed.modifiedCount)
    throw new AppError('OFFER_USED', 'You have already used this link to order.');
  const joining = msg.promptKind === 'join';
  const { windowEnd: _, ...input } = offer;
  try {
    const order = await placeOrder({
      user,
      input: { ...input, homeId: msg.refs.homeId, expectedTotal },
      source: 'email',
      confirmation: (placed, neighbours) => ({
        template: joining ? 'join_booked' : 'reminder_booked',
        vars: { code: deliveryCodeFor(placed._id), n: neighbours },
      }),
    });
    track(joining ? 'neighbour_alert_converted' : 'reminder_converted', { userId: user._id });
    await publish(`user:${user._id}`, 'email');
    const { gallons, total, windowStart, windowEnd } = order;
    return { orderId: order._id, gallons, total, windowStart, windowEnd };
  } catch (err) {
    await EmailMessage.updateOne({ _id: msg._id }, { $unset: { promptUsedAt: 1 } });
    throw err;
  }
}

/** A button in an email. The signed token proves the email reached this person. */
export const acceptFromLink = async ({ token, action, expectedTotal }) =>
  accept(await messageFrom(token, 'act'), action, expectedTotal);

/** The same button on the Messages page. */
export async function acceptFromSite(user, messageId, action) {
  const msg = await EmailMessage.findOne({ _id: messageId, userId: user._id }).lean();
  if (!msg) throw notFound('That message');
  return accept(msg, action);
}

/** Turns reminders and neighbour alerts off, or on again, from the link in any of them. */
export async function consentFromLink(token, optIn) {
  const msg = await messageFrom(token, 'stop');
  await updateConsent({ userId: msg.userId, optIn, source: optIn ? 'email_start' : 'email_stop' });
  if (!optIn) track('stop_received', { userId: msg.userId });
  return { emailReminders: optIn };
}
