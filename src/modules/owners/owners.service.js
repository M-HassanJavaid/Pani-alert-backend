import { now } from '../../lib/clock.js';
import { randomToken } from '../../lib/crypto.js';
import { transact } from '../../lib/db.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';
import { getSettings } from '../../lib/settings.js';
import { env } from '../../config/env.js';
import { Order } from '../../models/orders.js';
import { Owner, PriceList, Tanker } from '../../models/owners.js';
import { Area, CustomerProfile, Home, User } from '../../models/people.js';
import { fromPoint, toPoint } from '../../rules/geo.js';
import { ACTIVE_ORDER_STATUSES } from '../../shared/index.js';
import { enqueueEmail } from '../email/outbox.js';

/** Loads the signed-in owner. `statuses` limits which stages of the account may use a route. */
export const loadOwner =
  (statuses = ['active', 'paused']) =>
  async (req, _res, next) => {
    req.owner = await Owner.findOne({ userId: req.user._id }).lean();
    if (!req.owner) throw forbidden();
    if (!statuses.includes(req.owner.status)) {
      if (req.owner.status === 'invited')
        throw new AppError('OWNER_SETUP_NEEDED', 'Set up your tanker first.');
      throw new AppError('FORBIDDEN', 'This account is suspended. Please contact support.');
    }
    next();
  };

export const currentPrice = (ownerId, session) =>
  PriceList.findOne({ ownerId, effectiveFrom: { $lte: now() } })
    .sort({ effectiveFrom: -1, _id: -1 })
    .session(session ?? null)
    .lean();

export const activeTanker = (ownerId, session) =>
  Tanker.findOne({ ownerId, active: true })
    .session(session ?? null)
    .lean();

async function assertAreas(areaIds) {
  const found = await Area.countDocuments({ _id: { $in: areaIds }, active: true });
  if (found !== new Set(areaIds).size) throw notFound('One of those areas');
}

const vehicleTaken = (err) =>
  err.code === 11000 && err.keyPattern?.vehicleNo
    ? new AppError('VEHICLE_TAKEN', 'That vehicle number is already registered.', {
        fields: { vehicleNo: 'That vehicle number is already registered.' },
      })
    : err;

export async function addPrice(ownerId, { pricePer1000, deliveryCharge }, session) {
  const { officialRate1000 } = await getSettings();
  const [price] = await PriceList.create(
    [
      {
        ownerId,
        pricePer1000,
        deliveryCharge,
        effectiveFrom: now(),
        officialRef1000: officialRate1000,
      },
    ],
    { session },
  );
  return price;
}

/** Homes in these areas that nobody serves yet become this owner's customers. */
const adoptHomes = (ownerId, areaIds, session) =>
  Home.updateMany(
    { areaId: { $in: areaIds }, status: 'active', ownerId: null },
    { ownerId },
    { session },
  );

export async function setupOwner(owner, input) {
  await assertAreas(input.areaIds);
  try {
    await transact(async ({ session }) => {
      const done = await Owner.updateOne(
        { _id: owner._id, status: 'invited' },
        {
          businessName: input.businessName,
          areaIds: input.areaIds,
          capacityGallons: input.capacityGallons,
          minTripGallons: input.minTripGallons,
          status: 'active',
        },
        { session },
      );
      if (!done.modifiedCount)
        throw new AppError('OWNER_ALREADY_SET_UP', 'Your tanker is already set up.');
      await Tanker.create(
        [
          {
            ownerId: owner._id,
            vehicleNo: input.vehicleNo,
            capacityGallons: input.capacityGallons,
            waterSource: input.waterSource,
            waterSourceLocation: input.waterSourceLocation
              ? toPoint(input.waterSourceLocation)
              : undefined,
          },
        ],
        { session },
      );
      await User.updateOne({ _id: owner.userId }, { phone: input.phone }, { session });
      await addPrice(owner._id, input, session);
      await adoptHomes(owner._id, input.areaIds, session);
    });
  } catch (err) {
    throw vehicleTaken(err);
  }
  return settingsView(owner._id);
}

export async function settingsView(ownerId) {
  const [owner, tanker, price] = await Promise.all([
    Owner.findById(ownerId).populate('userId').lean(),
    activeTanker(ownerId),
    currentPrice(ownerId),
  ]);
  const { officialRate1000 } = await getSettings();
  return {
    status: owner.status,
    businessName: owner.businessName,
    phone: owner.userId.phone ?? null,
    areaIds: owner.areaIds,
    minTripGallons: owner.minTripGallons,
    capacityGallons: tanker?.capacityGallons,
    vehicleNo: tanker?.vehicleNo,
    waterSource: tanker?.waterSource,
    waterSourceLocation: fromPoint(tanker?.waterSourceLocation),
    pricePer1000: price?.pricePer1000,
    deliveryCharge: price?.deliveryCharge,
    officialRate1000,
    emailNewRequest: owner.notify.emailNewRequest,
    forecastEmail: owner.forecast.emailEnabled,
    forecastThreshold: owner.forecast.threshold,
    autoReminders: owner.autoReminders,
    inviteUrl: `${env.APP_URL}/c/login?invite=${owner.inviteToken}`,
  };
}

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export async function updateSettings(owner, patch) {
  if (patch.areaIds) await assertAreas(patch.areaIds);
  const capacity = patch.capacityGallons ?? owner.capacityGallons;
  if ((patch.minTripGallons ?? owner.minTripGallons) > capacity) {
    const message = 'Your smallest trip cannot be larger than your tanker.';
    throw new AppError('VALIDATION', message, { fields: { minTripGallons: message } });
  }
  try {
    await transact(async ({ session }) => {
      await Owner.updateOne(
        { _id: owner._id },
        defined({
          businessName: patch.businessName,
          areaIds: patch.areaIds,
          capacityGallons: patch.capacityGallons,
          minTripGallons: patch.minTripGallons,
          status: patch.status,
          'notify.emailNewRequest': patch.emailNewRequest,
          'forecast.emailEnabled': patch.forecastEmail,
          'forecast.threshold': patch.forecastThreshold,
        }),
        { session },
      );
      if (patch.phone)
        await User.updateOne({ _id: owner.userId }, { phone: patch.phone }, { session });
      const where = patch.waterSourceLocation;
      await Tanker.updateOne(
        { ownerId: owner._id, active: true },
        {
          $set: defined({
            capacityGallons: patch.capacityGallons,
            vehicleNo: patch.vehicleNo,
            waterSource: patch.waterSource,
            waterSourceLocation: where ? toPoint(where) : undefined,
          }),
          ...(where === null && { $unset: { waterSourceLocation: 1 } }),
        },
        { session },
      );
      if (patch.areaIds) await adoptHomes(owner._id, patch.areaIds, session);
    });
  } catch (err) {
    throw vehicleTaken(err);
  }
  return settingsView(owner._id);
}

/** Creates an owner account for an admin and emails the sign-in link. */
export async function inviteOwner({ email, businessName, convertCustomer = false }) {
  const existing = await User.findOne({ email }).lean();
  if (existing && existing.role !== 'customer')
    throw new AppError('EMAIL_TAKEN', 'That address already has an owner or admin account.');
  const profile = existing && (await CustomerProfile.findOne({ userId: existing._id }).lean());
  if (profile?.defaultHomeId) {
    if (!convertCustomer)
      throw new AppError(
        'OWNER_IS_CUSTOMER',
        'That address belongs to a customer with a saved home. Make them an owner instead?',
      );
    const busy = { customerId: profile._id, status: { $in: ACTIVE_ORDER_STATUSES } };
    if (await Order.exists(busy))
      throw new AppError(
        'ORDER_ACTIVE_EXISTS',
        'This customer has an active order. Try again once it is finished.',
      );
  }
  return transact(async ({ session }) => {
    if (profile?.defaultHomeId) {
      // Their old orders stay on record; the home just stops ordering and getting alerts.
      await Home.updateMany({ customerId: profile._id }, { status: 'archived' }, { session });
      await CustomerProfile.updateOne(
        { _id: profile._id },
        { $unset: { defaultHomeId: 1 }, remindersEnabled: false },
        { session },
      );
    }
    const user = await User.findOneAndUpdate(
      { email },
      { $set: { role: 'owner' } },
      { upsert: true, returnDocument: 'after', session, setDefaultsOnInsert: true },
    ).lean();
    const [owner] = await Owner.create(
      [
        {
          userId: user._id,
          businessName,
          status: 'invited',
          areaIds: [],
          inviteToken: randomToken(),
        },
      ],
      { session },
    );
    await enqueueEmail(
      {
        to: email,
        userId: user._id,
        purpose: 'system',
        template: 'owner_invite',
        vars: { business: businessName },
        dedupeKey: `owner:${owner._id}:invite`,
      },
      session,
    );
    return { id: owner._id, email, businessName, status: 'invited' };
  });
}
