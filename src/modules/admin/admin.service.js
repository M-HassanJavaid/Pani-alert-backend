import { now } from '../../lib/clock.js';
import { AppError, notFound } from '../../lib/errors.js';
import { Dispute, Order } from '../../models/orders.js';
import { Owner } from '../../models/owners.js';
import { CustomerProfile, Home, Session, User, WaitlistEntry } from '../../models/people.js';
import { EmailMessage } from '../../models/system.js';
import {
  FULFILLED_ORDER_STATUSES,
  formatHome,
  formatPhone,
  normalisePhone,
} from '../../shared/index.js';
import { fromPoint } from '../../rules/geo.js';
import { settleLockedStop } from '../trips/trips.service.js';

const showPhone = (phone) => (phone ? formatPhone(phone) : null);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const contains = (s) => ({ $regex: escapeRegex(s), $options: 'i' });
const paged = (query, { page, limit }) => query.skip((page - 1) * limit).limit(limit);

const people = [
  { path: 'homeId', populate: 'areaId' },
  { path: 'customerId', populate: 'userId' },
  { path: 'ownerId' },
];

/** Finds orders by email, phone, order number, house number or lane. */
export async function searchOrders({ q, page, limit }) {
  let filter = {};
  const phone = normalisePhone(q);
  if (phone || q.includes('@')) {
    const users = await User.find(phone ? { phone } : { email: q.toLowerCase() }).distinct('_id');
    const profiles = await CustomerProfile.find({ userId: { $in: users } }).distinct('_id');
    filter = { customerId: { $in: profiles } };
  } else if (/^PA-/i.test(q)) {
    filter = { number: contains(q) };
  } else if (q) {
    const homes = await Home.find({
      $or: [{ houseNo: contains(q) }, { lane: contains(q) }],
    }).distinct('_id');
    filter = { homeId: { $in: homes } };
  }
  const [orders, total] = await Promise.all([
    paged(Order.find(filter).sort({ createdAt: -1 }), { page, limit })
      .populate(people)
      .lean(),
    Order.countDocuments(filter),
  ]);
  return {
    total,
    rows: orders.map((o) => ({
      id: o._id,
      number: o.number,
      status: o.status,
      mode: o.mode,
      source: o.source,
      gallons: o.gallons,
      amount: o.finalAmount ?? o.total,
      windowStart: o.windowStart,
      windowEnd: o.windowEnd,
      home: formatHome(o.homeId),
      area: o.homeId.areaId.name,
      ownerName: o.ownerId.businessName,
      customer: {
        id: o.customerId.userId._id,
        name: o.customerId.userId.name ?? null,
        email: o.customerId.userId.email,
        phone: showPhone(o.customerId.userId.phone),
        status: o.customerId.userId.status,
      },
      reason: o.declineReason ?? o.cancelReason ?? null,
      timeline: o.timeline,
    })),
  };
}

export async function listDisputes({ status, page, limit }) {
  const filter = status ? { status } : {};
  const [rows, total] = await Promise.all([
    paged(Dispute.find(filter).sort({ createdAt: -1 }), { page, limit })
      .populate([{ path: 'orderId', populate: people }])
      .lean(),
    Dispute.countDocuments(filter),
  ]);
  // Repeated claims by one customer need a closer look (spec 15.3).
  const customers = rows.map((d) => d.orderId.customerId._id);
  const theirOrders = await Order.find({ customerId: { $in: customers } }, 'customerId').lean();
  const claims = await Dispute.find(
    { raisedBy: 'customer', orderId: { $in: theirOrders.map((o) => o._id) } },
    'orderId',
  ).lean();
  const customerOf = new Map(theirOrders.map((o) => [String(o._id), String(o.customerId)]));
  const countFor = (id) =>
    claims.filter((c) => customerOf.get(String(c.orderId)) === String(id)).length;
  return {
    total,
    rows: rows.map((d) => ({
      id: d._id,
      status: d.status,
      reason: d.reason,
      raisedBy: d.raisedBy,
      needsOutcome: d.reason === 'other' && d.orderId.status === 'en_route',
      orderNumber: d.orderId.number,
      home: formatHome(d.orderId.homeId),
      ownerName: d.orderId.ownerId.businessName,
      customerPhone: showPhone(d.orderId.customerId.userId.phone),
      customerClaims: countFor(d.orderId.customerId._id),
      orderedGallons: d.orderId.gallons,
      claimedGallons: d.claimedGallons ?? null,
      note: d.note ?? null,
      resolution: d.resolution ?? null,
      createdAt: d.createdAt,
    })),
  };
}

export async function settleDispute(admin, id, { status, resolution, outcome }) {
  const dispute = await Dispute.findById(id).lean();
  if (!dispute) throw notFound('That dispute');
  if (dispute.status !== 'open')
    throw new AppError('DISPUTE_SETTLED', 'This dispute is already closed.');
  const order = await Order.findById(dispute.orderId).lean();
  if (dispute.reason === 'other' && order.status === 'en_route') {
    if (!outcome) {
      const message = 'Say whether the water was delivered.';
      throw new AppError('VALIDATION', message, { fields: { outcome: message } });
    }
    await settleLockedStop(order._id, outcome);
  }
  await Dispute.updateOne(
    { _id: id, status: 'open' },
    { status, resolution, resolvedBy: admin._id, resolvedAt: now() },
  );
  return dispute;
}

/** Support sees that a code was sent, but not the code. */
const hideCodes = (body) => body.replace(/(code:? )\d{4,6}/gi, '$1****');

export async function listEmails({ q, status, page, limit }) {
  const filter = {
    ...(status && { status }),
    ...(q && (q.includes('@') ? { to: q.toLowerCase() } : { templateKey: contains(q) })),
  };
  const [rows, total] = await Promise.all([
    paged(EmailMessage.find(filter).sort({ createdAt: -1, _id: -1 }), { page, limit }).lean(),
    EmailMessage.countDocuments(filter),
  ]);
  return {
    total,
    rows: rows.map((m) => ({
      id: m._id,
      to: m.to,
      subject: m.subject,
      purpose: m.purpose,
      templateKey: m.templateKey ?? null,
      body: hideCodes(m.body),
      status: m.status,
      error: m.error ?? null,
      attempts: m.attempts ?? 0,
      createdAt: m.createdAt,
      canResend: canResend(m),
    })),
  };
}

const canResend = (m) =>
  ['failed', 'sent'].includes(m.status) && m.purpose !== 'otp' && !m.redactedAt;

/** Puts a message back in the outbox. Consent and trip checks still run before it goes out. */
export async function resendEmail(id) {
  const msg = await EmailMessage.findById(id).lean();
  if (!msg) throw notFound('That message');
  if (!canResend(msg))
    throw new AppError('EMAIL_NOT_RESENDABLE', 'This message cannot be sent again.');
  await EmailMessage.updateOne(
    { _id: id, status: msg.status },
    {
      $set: { status: 'queued', attempts: 0, sendAfter: now(), resentAt: now() },
      $unset: { error: 1, leaseUntil: 1 },
    },
  );
}

/** People outside every service area who asked to be told, newest first. */
export async function listWaitlist({ page, limit }) {
  const [rows, total] = await Promise.all([
    paged(WaitlistEntry.find().sort({ createdAt: -1, _id: -1 }), { page, limit })
      .populate('userId')
      .lean(),
    WaitlistEntry.countDocuments(),
  ]);
  return {
    total,
    rows: rows.map((w) => ({
      id: w._id,
      areaName: w.areaName,
      email: w.userId?.email ?? null,
      location: fromPoint(w.location),
      createdAt: w.createdAt,
    })),
  };
}

export async function listOwners() {
  const [owners, withHistory] = await Promise.all([
    Owner.find().sort({ createdAt: -1 }).populate(['userId', 'areaIds']).lean(),
    Order.find({ status: { $in: [...FULFILLED_ORDER_STATUSES, 'expired'] } }).distinct('ownerId'),
  ]);
  return owners.map((o) => ({
    id: o._id,
    businessName: o.businessName,
    email: o.userId.email,
    phone: showPhone(o.userId.phone),
    status: o.status,
    verified: Boolean(o.verifiedAt),
    // A score with nothing behind it would only mislead.
    reliabilityScore: withHistory.some((id) => id.equals(o._id)) ? o.reliabilityScore : null,
    rating: o.ratingCount ? Math.round(o.ratingAvg * 10) / 10 : null,
    areas: o.areaIds.map((a) => a.name),
  }));
}

/** Activating an owner is also how an admin verifies them. */
export async function setOwnerStatus(id, status) {
  const owner = await Owner.findById(id).lean();
  if (!owner) throw notFound('That owner');
  if (owner.status === 'invited')
    throw new AppError('OWNER_SETUP_NEEDED', 'This owner has not finished setting up yet.');
  await Owner.updateOne(
    { _id: id },
    { status, ...(status === 'active' && { verifiedAt: owner.verifiedAt ?? now() }) },
  );
  return owner;
}

export async function setUserStatus(id, status) {
  const user = await User.findOne({ _id: id, role: 'customer' }).lean();
  if (!user) throw notFound('That customer');
  await User.updateOne({ _id: id }, { status });
  if (status === 'blocked')
    await Session.updateMany({ userId: id, revokedAt: null }, { revokedAt: new Date() });
  return user;
}
