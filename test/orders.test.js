import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { now, setClock } from '../src/lib/clock.js';
import { Order, Pool } from '../src/models/orders.js';
import { Home } from '../src/models/people.js';
import { EmailMessage } from '../src/models/system.js';
import { Owner } from '../src/models/owners.js';
import { inviteOwner } from '../src/modules/owners/owners.service.js';
import {
  HERE,
  deliverEmail,
  makeArea,
  makeCustomer,
  makeOwner,
  nextEmail,
  north,
  signIn,
} from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();
/** Wednesday 6-8 pm in Karachi. */
const EVENING = '2027-01-06T13:00:00.000Z';
const orderBody = (c, extra = {}) => ({
  homeId: c.home.id,
  gallons: 1000,
  windowStart: EVENING,
  mode: 'pool',
  ...extra,
});
const place = (c, extra) => c.post('/orders', orderBody(c, extra));

async function world(ownerOptions) {
  const area = await makeArea();
  const owner = await makeOwner(area, ownerOptions);
  return { area, owner };
}

describe('owner setup and prices', () => {
  const setup = (area, extra = {}) => ({
    businessName: 'Al-Noor Tankers',
    phone: '0321-7654321',
    capacityGallons: 3000,
    vehicleNo: 'jz-4821',
    waterSource: 'NIPA hydrant',
    areaIds: [String(area._id)],
    minTripGallons: 2000,
    pricePer1000: 3200,
    deliveryCharge: 600,
    ...extra,
  });

  it('invites an owner, who sets up and takes over unserved homes', async () => {
    const area = await makeArea();
    const waiting = await makeCustomer(area);
    expect(waiting.home.hasOwner).toBe(false);
    const email = nextEmail();
    await inviteOwner({ email, businessName: 'Al-Noor' });
    const owner = await signIn(email);
    expect((await owner.get('/owner/requests')).body.error.code).toBe('OWNER_SETUP_NEEDED');
    const bad = await owner.post(
      '/owner/setup',
      setup(area, { pricePer1000: 0, areaIds: [], minTripGallons: 5000 }),
    );
    expect(Object.keys(bad.body.error.details.fields)).toEqual(
      expect.arrayContaining(['areaIds', 'pricePer1000']),
    );
    const res = await owner.post('/owner/setup', setup(area)).expect(200);
    expect(res.body.data).toMatchObject({
      status: 'active',
      vehicleNo: 'JZ-4821',
      pricePer1000: 3200,
    });
    expect((await Home.findOne().lean()).ownerId).toBeTruthy();
    await owner.post('/owner/setup', setup(area)).expect(409);
  });

  it('applies price changes to new orders only', async () => {
    const { area, owner } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    const first = await place(a).expect(201);
    await owner.post('/owner/prices', { pricePer1000: 4000, deliveryCharge: 900 }).expect(201);
    const joined = await place(b).expect(201);
    expect(joined.body.data.price.pricePer1000).toBe(3200);
    expect((await a.get(`/orders/${first.body.data.id}`)).body.data.price.total).toBe(3500);
    const solo = await makeCustomer(area, { at: north(200) });
    expect((await place(solo, { mode: 'solo' })).body.data.price.total).toBe(4900);
  });
});

describe('quotes and orders', () => {
  it('prices the worked example end to end', async () => {
    const { area } = await world();
    const [first, ahmed] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await place(first, { gallons: 1500 }).expect(201);
    const quote = await ahmed.post('/orders/quote', orderBody(ahmed)).expect(200);
    expect(quote.body.data).toMatchObject({ total: 3440, savedVsSolo: 360, joinsExisting: true });
    const order = await place(ahmed, { expectedTotal: 3440 }).expect(201);
    expect(order.body.data.pool.members).toEqual([
      { label: 'House 12, Lane 4', gallons: 1500, total: 5160, isYou: false },
      { label: 'House 12, Lane 4', gallons: 1000, total: 3440, isYou: true },
    ]);
    const shares = (await Order.find().lean()).map((o) => o.deliveryShare);
    expect(shares.reduce((x, y) => x + y)).toBe(600);
    expect(JSON.stringify(order.body.data)).not.toContain(first.phone);
    expect(order.body.data.deliveryCode).toBeNull();
  });

  it('never raises a price when a neighbour leaves', async () => {
    const { area } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    const mine = (await place(a)).body.data.id;
    const theirs = (await place(b)).body.data.id;
    await b.post(`/orders/${theirs}/cancel`).expect(200);
    const after = (await a.get(`/orders/${mine}`)).body.data;
    expect(after.price.total).toBe(3500);
    expect(after.pool.members).toHaveLength(1);
  });

  it('allows one active order per home, even at the same moment', async () => {
    const { area } = await world();
    const c = await makeCustomer(area);
    const results = await Promise.all([place(c), place(c), place(c)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await Order.countDocuments()).toBe(1);
    expect((await Pool.findOne({ status: 'open' }).lean()).filledGallons).toBe(1000);
  });

  it('returns the same order for a repeated Idempotency-Key', async () => {
    const { area } = await world();
    const c = await makeCustomer(area);
    const key = randomUUID();
    const first = await place(c).set('idempotency-key', key).expect(201);
    const again = await place(c).set('idempotency-key', key).expect(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    await place(c, { gallons: 500 }).set('idempotency-key', key).expect(409);
  });

  it('never overfills a tanker when several homes join at once', async () => {
    const { area } = await world({ capacityGallons: 3000 });
    const first = await makeCustomer(area);
    const { pool } = (await place(first)).body.data;
    const others = [];
    for (let i = 1; i <= 4; i += 1) others.push(await makeCustomer(area, { at: north(i * 20) }));
    const results = await Promise.all(others.map((c) => place(c, { poolId: pool.id })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    const stored = await Pool.findById(pool.id).lean();
    expect(stored).toMatchObject({ filledGallons: 3000, status: 'locked' });
    expect(await Order.countDocuments({ poolId: pool.id })).toBe(3);
  });

  it('only pools homes within 500 m in the same window', async () => {
    const { area } = await world();
    const [a, far, near] = [
      await makeCustomer(area),
      await makeCustomer(area, { at: north(600) }),
      await makeCustomer(area, { at: north(450) }),
    ];
    const pool = (await place(a)).body.data.pool.id;
    expect((await place(far, { poolId: pool })).body.error.code).toBe('ORDER_POOL_TOO_FAR');
    expect((await place(far)).body.data.pool.id).not.toBe(pool);
    const seen = await near.get(`/homes/${near.home.id}/nearby-pools`).expect(200);
    expect(seen.body.data.map((p) => p.id)).toContain(pool);
    expect(JSON.stringify(seen.body.data)).not.toMatch(/House 12/);
  });

  it.each([
    [{ gallons: 2000 }, 'ORDER_JOIN_LIMIT'],
    [{ windowStart: '2027-01-06T07:00:00.000Z' }, 'ORDER_WINDOW_CLOSED'],
    [{ expectedTotal: 100 }, 'ORDER_PRICE_CHANGED'],
    [{ gallons: 700 }, 'VALIDATION'],
  ])('refuses %j with %s', async (extra, code) => {
    const { area } = await world();
    const c = await makeCustomer(area);
    expect((await place(c, extra)).body.error.code).toBe(code);
    expect(await Pool.countDocuments()).toBe(0);
  });

  it('explains when the owner has paused', async () => {
    const { area, owner } = await world();
    const c = await makeCustomer(area);
    await owner.patch('/owner/settings', { status: 'paused' }).expect(200);
    const res = await place(c).expect(409);
    expect(res.body.error).toMatchObject({
      code: 'ORDER_OWNER_PAUSED',
      message: 'Al-Noor Tankers is not taking requests right now.',
    });
    expect((await c.get(`/orders/options?homeId=${c.home.id}`)).body.data.takingOrders).toBe(false);
  });

  it('switches to solo at the locked price and leaves the pool open for others', async () => {
    const { area } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await place(a);
    const id = (await place(b)).body.data.id;
    const solo = await b.post(`/orders/${id}/switch-to-solo`).expect(200);
    expect(solo.body.data).toMatchObject({
      mode: 'solo',
      price: { total: 3800 },
      pool: { private: true },
    });
    expect((await Pool.findOne({ private: false }).lean()).filledGallons).toBe(1000);
    await b.post(`/orders/${id}/switch-to-solo`).expect(409);
  });

  it('makes an invite link for members only', async () => {
    const { area } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    const pool = (await place(a)).body.data.pool.id;
    const res = await a.post(`/pools/${pool}/invite`).expect(200);
    expect(res.body.data.url).toMatch(`/c/order?pool=${pool}`);
    await b.post(`/pools/${pool}/invite`).expect(404);
  });

  it("hides other people's orders", async () => {
    const { area } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area)];
    const id = (await place(a)).body.data.id;
    await b.get(`/orders/${id}`).expect(404);
    await b.post(`/orders/${id}/cancel`).expect(404);
    await b.get(`/orders/${id}/events`).expect(404);
  });
});

describe('neighbour alerts (AC 2)', () => {
  it('emails every opted-in home within 500 m and nobody else', async () => {
    const { area } = await world();
    const a = await makeCustomer(area);
    const near = await makeCustomer(area, { at: north(100) });
    const edge = await makeCustomer(area, { at: north(490) });
    const optedOut = await makeCustomer(area, { at: north(120), emailReminders: false });
    const far = await makeCustomer(area, { at: north(600) });
    await deliverEmail();
    const order = (await place(a)).body.data;
    const alerts = (await deliverEmail()).filter((m) => m.purpose === 'neighbour_alert');
    expect(alerts.map((m) => m.to).sort()).toEqual([near.email, edge.email].sort());
    expect(alerts[0].text).toMatch(
      'Lane 4 ordered a tanker for Wed 6 Jan, 6–8 pm. 1,000 of 3,000 gal filled.',
    );
    for (const c of [optedOut, far]) expect(alerts.map((m) => m.to)).not.toContain(c.email);
    const detail = (await a.get(`/orders/${order.id}`)).body.data;
    expect(detail.alerts).toEqual([
      { label: 'House 12, Lane 4', status: 'sent', joinedGallons: null },
      { label: 'House 12, Lane 4', status: 'sent', joinedGallons: null },
    ]);
  });

  it('sends an information-only alert for solo orders', async () => {
    const { area } = await world();
    const [a] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await deliverEmail();
    await place(a, { mode: 'solo' });
    const alert = (await deliverEmail()).find((m) => m.purpose === 'neighbour_alert');
    expect(alert.text).not.toContain('Reply J');
  });

  it('waits until 08:00 at night, and drops the alert if the trip is gone by then', async () => {
    const { area } = await world();
    const [a] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await deliverEmail();
    setClock(new Date('2027-01-06T17:00:00Z'));
    const tomorrow = { windowStart: '2027-01-07T13:00:00.000Z' };
    const id = (await place(a, tomorrow)).body.data.id;
    expect((await deliverEmail()).map((m) => m.purpose).sort()).toEqual([
      'order_update',
      'owner_alert',
    ]);
    expect((await a.get(`/orders/${id}`)).body.data.alerts[0].status).toBe('queued');
    await a.post(`/orders/${id}/cancel`).expect(200);
    setClock(new Date('2027-01-07T03:00:01Z'));
    expect(await deliverEmail()).toEqual([]);
    expect((await EmailMessage.findOne({ purpose: 'neighbour_alert' }).lean()).error).toBe(
      'Not sent: trip closed',
    );
  });

  it('sends at most three alerts a day to one home', async () => {
    const { area } = await world();
    const quiet = await makeCustomer(area);
    const others = [];
    for (let i = 1; i <= 4; i += 1)
      others.push(await makeCustomer(area, { at: north(i * 20), emailReminders: false }));
    for (const c of others) await place(c, { mode: 'solo' }).expect(201);
    expect(await EmailMessage.countDocuments({ to: quiet.email, purpose: 'neighbour_alert' })).toBe(
      3,
    );
  });

  it('texts the owner once per trip, unless turned off', async () => {
    const { area, owner } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await place(a);
    await place(b);
    expect(await EmailMessage.countDocuments({ to: owner.email, purpose: 'owner_alert' })).toBe(1);
    await Owner.updateOne({}, { 'notify.emailNewRequest': false });
    await place(await makeCustomer(area, { at: HERE }), { mode: 'solo' });
    expect(await EmailMessage.countDocuments({ to: owner.email, purpose: 'owner_alert' })).toBe(1);
  });
});

it('keeps the clock in the past out of the options', async () => {
  const { area } = await world();
  const c = await makeCustomer(area);
  const res = await c.get(`/orders/options?homeId=${c.home.id}`).expect(200);
  expect(res.body.data.windows).toHaveLength(3);
  expect(new Date(res.body.data.windows[0].start) > now()).toBe(true);
});
