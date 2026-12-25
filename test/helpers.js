import request from 'supertest';
import { createApp } from '../src/app.js';
import { sendNext } from '../src/modules/email/outbox.js';
import { Owner, PriceList, Tanker } from '../src/models/owners.js';
import { Area, User } from '../src/models/people.js';
import { now } from '../src/lib/clock.js';
import { settled } from '../src/lib/later.js';

export const app = createApp();
export const HERE = { lat: 24.92, lng: 67.09 };
/** A point `metres` north of the usual test home. */
export const north = (metres) => ({ lat: HERE.lat + metres / 111_195, lng: HERE.lng });

const square = (lat, lng, r = 0.01) => ({
  type: 'Polygon',
  coordinates: [
    [
      [lng - r, lat - r],
      [lng + r, lat - r],
      [lng + r, lat + r],
      [lng - r, lat + r],
      [lng - r, lat - r],
    ],
  ],
});

export const makeArea = (name = 'Block 5', at = HERE) =>
  Area.create({ name, city: 'Karachi', polygon: square(at.lat, at.lng) });

let serial = 0;
export const nextPhone = () => `+92300${String((serial += 1)).padStart(7, '0')}`;
export const nextEmail = () => `person${(serial += 1)}@example.com`;

/** An `agent` that sends the bearer token with every call. */
export function client(token) {
  const call = (method) => (path, body) => {
    const req = request(app)[method](`/api/v1${path}`).set('authorization', `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
  };
  return { token, get: call('get'), post: call('post'), patch: call('patch') };
}

export async function signIn(email = nextEmail(), extra = {}) {
  await request(app).post('/api/v1/auth/otp/request').send({ email }).expect(200);
  const res = await request(app)
    .post('/api/v1/auth/otp/verify')
    .send({ email, code: '123456', ...extra })
    .expect(200);
  return { ...client(res.body.data.accessToken), email, res };
}

export async function makeOwner(area, overrides = {}) {
  const [email, phone] = [nextEmail(), nextPhone()];
  const user = await User.create({
    email,
    phone,
    role: 'owner',
    name: 'Bilal Khan',
    emailVerifiedAt: now(),
  });
  const { capacityGallons = 3000, pricePer1000 = 3200, deliveryCharge = 600, ...rest } = overrides;
  const owner = await Owner.create({
    userId: user._id,
    businessName: 'Al-Noor Tankers',
    status: 'active',
    areaIds: [area._id],
    capacityGallons,
    minTripGallons: 1000,
    inviteToken: `invite-${email}`,
    ...rest,
  });
  const tanker = await Tanker.create({
    ownerId: owner._id,
    vehicleNo: `JZ-${phone.slice(-4)}`,
    capacityGallons,
    waterSource: 'NIPA hydrant',
  });
  await PriceList.create({
    ownerId: owner._id,
    pricePer1000,
    deliveryCharge,
    effectiveFrom: now(),
    officialRef1000: 1560,
  });
  return { ...(await signIn(email)), phone, owner, tanker, user };
}

export async function makeCustomer(area, { at = HERE, emailReminders = true, ...home } = {}) {
  const customer = await signIn(undefined, { emailReminders });
  const phone = nextPhone();
  const res = await customer
    .post('/homes', {
      areaId: String(area._id),
      lane: 'Lane 4',
      houseNo: '12',
      type: 'house',
      tankGallons: 1000,
      location: at,
      phone,
      ...home,
    })
    .expect(201);
  return { ...customer, phone, home: res.body.data };
}

/** Sends everything due and returns it, like a mail server would see it. */
export async function deliverEmail(provider) {
  await settled();
  const sent = [];
  const capture = provider ?? {
    send: async (to, email, meta) => {
      sent.push({ to, ...email, purpose: meta.purpose });
      return { providerId: `test-${meta.id}` };
    },
  };
  while (await sendNext(capture));
  return sent;
}

/** The private token behind an action button, such as `order`, `join` or `stop`. */
export const tokenIn = (mail, action) => mail.text.split(`/email/${action}#`)[1]?.split(/\s/)[0];
