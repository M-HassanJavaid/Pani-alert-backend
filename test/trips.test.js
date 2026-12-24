import { describe, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.js';
import { runDueJobs } from '../src/jobs/schedule.js';
import { now, setClock } from '../src/lib/clock.js';
import { deliveryCodeFor } from '../src/lib/crypto.js';
import { Dispute, HomeStats, Order, Payment, Pool, Trip } from '../src/models/orders.js';
import { Owner } from '../src/models/owners.js';
import { settleLockedStop } from '../src/modules/trips/trips.service.js';
import { deliverEmail, makeArea, makeCustomer, makeOwner, north } from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();
const EVENING = '2027-01-06T13:00:00.000Z';
const place = (c, extra = {}) =>
  c
    .post('/orders', {
      homeId: c.home.id,
      gallons: 1000,
      windowStart: EVENING,
      mode: 'pool',
      ...extra,
    })
    .expect(201);
const tick = async (iso) => {
  setClock(new Date(iso));
  await runDueJobs(jobs);
};

/** Two neighbours in one accepted trip. The second lives 100 m further on. */
async function acceptedTrip() {
  const area = await makeArea();
  const owner = await makeOwner(area);
  const [a, b] = [
    await makeCustomer(area),
    await makeCustomer(area, { at: north(100), houseNo: '14' }),
  ];
  const first = (await place(a)).body.data;
  const second = (await place(b)).body.data;
  const trip = (await owner.post(`/owner/pools/${first.pool.id}/accept`).expect(200)).body.data;
  return { area, owner, a, b, orders: [first.id, second.id], trip };
}
async function deliver(owner, trip, index, code) {
  const stop = trip.stops[index];
  const path = `/owner/trips/${trip.id}/stops/${stop.id}`;
  await owner.post(`${path}/arrive`).expect(200);
  await owner.post(`${path}/fill`).expect(200);
  return owner.post(`${path}/complete`, { code });
}

describe('requests', () => {
  it('masks phone numbers until the owner accepts, then emails each code', async () => {
    const area = await makeArea();
    const owner = await makeOwner(area);
    const a = await makeCustomer(area);
    const order = (await place(a)).body.data;
    const [request] = (await owner.get('/owner/requests').expect(200)).body.data;
    expect(request).toMatchObject({
      type: 'pool',
      filledGallons: 1000,
      earnings: 3800,
      area: 'Block 5',
    });
    expect(request.stops[0].phone).toMatch(/\*{4}/);
    await deliverEmail();
    const trip = (await owner.post(`/owner/pools/${request.id}/accept`).expect(200)).body.data;
    expect(trip.stops[0].customer.phone).toBe(a.phone);
    const [mail] = await deliverEmail();
    expect(mail.text).toContain(`Delivery code: ${deliveryCodeFor(order.id)}`);
    const detail = (await a.get(`/orders/${order.id}`)).body.data;
    expect(detail).toMatchObject({ status: 'accepted', deliveryCode: deliveryCodeFor(order.id) });
    expect(detail.owner).toMatchObject({ driverName: 'Bilal', driverPhone: owner.phone });
    expect(JSON.stringify(await Order.findById(order.id).lean())).not.toContain(
      `"${detail.deliveryCode}"`,
    );
  });

  it("asks before accepting below the smallest trip, and hides other owners' requests", async () => {
    const area = await makeArea();
    const owner = await makeOwner(area, { minTripGallons: 2000 });
    const rival = await makeOwner(area);
    const order = (await place(await makeCustomer(area))).body.data;
    const path = `/owner/pools/${order.pool.id}/accept`;
    expect((await rival.get('/owner/requests')).body.data).toEqual([]);
    await rival.post(path).expect(404);
    await rival.post(`/owner/pools/${order.pool.id}/decline`, { reason: 'Other' }).expect(404);
    expect((await owner.post(path)).body.error.code).toBe('TRIP_BELOW_MINIMUM');
    await owner.post(path, { acceptBelowMinimum: true }).expect(200);
    await owner.post(path, { acceptBelowMinimum: true }).expect(409);
  });

  it('declines with a reason and tells the customer', async () => {
    const area = await makeArea();
    const owner = await makeOwner(area);
    const a = await makeCustomer(area);
    const order = (await place(a)).body.data;
    await deliverEmail();
    await owner
      .post(`/owner/pools/${order.pool.id}/decline`, { reason: 'Vehicle problem' })
      .expect(200);
    expect((await a.get(`/orders/${order.id}`)).body.data).toMatchObject({
      status: 'declined',
      reason: 'Vehicle problem',
    });
    expect((await deliverEmail())[0].text).toMatch('could not take this trip');
    await place(a);
  });
});

describe('cutoff and timeout jobs', () => {
  it('locks a pool two hours before the window and expires it 30 minutes later', async () => {
    const area = await makeArea();
    await makeOwner(area);
    const a = await makeCustomer(area);
    const order = (await place(a)).body.data;
    await tick('2027-01-06T10:59:00Z');
    expect((await Pool.findOne().lean()).status).toBe('open');
    await tick('2027-01-06T11:00:00Z');
    expect((await Pool.findOne().lean()).status).toBe('locked');
    await tick('2027-01-06T11:29:00Z');
    expect((await Order.findOne().lean()).status).toBe('requested');
    await tick('2027-01-06T11:30:00Z');
    expect((await a.get(`/orders/${order.id}`)).body.data.status).toBe('expired');
    expect((await Owner.findOne().lean()).reliabilityScore).toBe(60);
  });

  it('gives a solo request 30 minutes, not counting quiet hours', async () => {
    const area = await makeArea();
    await makeOwner(area);
    const a = await makeCustomer(area);
    setClock(new Date('2027-01-06T17:30:00Z'));
    await place(a, { mode: 'solo', windowStart: '2027-01-07T13:00:00.000Z' });
    await tick('2027-01-07T03:29:00Z');
    expect((await Order.findOne().lean()).status).toBe('requested');
    await tick('2027-01-07T03:30:00Z');
    expect((await Order.findOne().lean()).status).toBe('expired');
  });
});

describe('running a trip', () => {
  it('goes stop by stop with codes and adds up the earnings', async () => {
    const { owner, a, b, orders, trip } = await acceptedTrip();
    expect(trip.stops.map((s) => s.home)).toEqual(['House 12, Lane 4', 'House 14, Lane 4']);
    await owner.post(`/owner/trips/${trip.id}/stops/${trip.stops[0].id}/arrive`).expect(409);
    await owner.post(`/owner/trips/${trip.id}/start`).expect(200);
    expect((await b.get(`/orders/${orders[1]}`)).body.data.tracking).toMatchObject({
      stopsBefore: 1,
      etaMinutes: 30,
    });
    await owner.post(`/owner/trips/${trip.id}/stops/${trip.stops[1].id}/arrive`).expect(409);
    await a.post(`/orders/${orders[0]}/cancel`).expect(409);
    const one = await deliver(owner, trip, 0, deliveryCodeFor(orders[0]));
    expect(one.body.data).toMatchObject({ status: 'in_progress', currentStopId: trip.stops[1].id });
    expect(one.body.data.stops[0].customer).toBeNull();
    const two = await deliver(owner, trip, 1, deliveryCodeFor(orders[1]));
    expect(two.body.data).toMatchObject({
      status: 'completed',
      earnings: 7000,
      deliveredGallons: 2000,
    });
    expect((await HomeStats.findOne({ homeId: a.home.id }).lean()).deliveries).toBe(1);
  });

  it('never completes on a wrong code and locks after five (AC 5)', async () => {
    const { owner, a, orders, trip } = await acceptedTrip();
    await owner.post(`/owner/trips/${trip.id}/start`);
    const right = deliveryCodeFor(orders[0]);
    const wrong = right === '0000' ? '1111' : '0000';
    const path = `/owner/trips/${trip.id}/stops/${trip.stops[0].id}/complete`;
    expect((await deliver(owner, trip, 0, wrong)).body.error).toMatchObject({
      code: 'TRIP_CODE_MISMATCH',
      details: { attemptsLeft: 4 },
    });
    for (let i = 0; i < 3; i += 1) await owner.post(path, { code: wrong }).expect(400);
    const fifth = await owner.post(path, { code: wrong }).expect(423);
    expect(fifth.body.error).toMatchObject({
      code: 'TRIP_STOP_LOCKED',
      details: { supportPhone: expect.any(String) },
    });
    await owner.post(path, { code: right }).expect(423);
    expect((await Order.findById(orders[0]).lean()).status).toBe('en_route');
    // The driver can carry on, and support settles the locked stop later.
    const next = await deliver(owner, trip, 1, deliveryCodeFor(orders[1]));
    expect(next.body.data.status).toBe('completed');
    expect((await Dispute.findOne().lean()).reason).toBe('other');
    await settleLockedStop(orders[0], 'delivered');
    expect((await a.get(`/orders/${orders[0]}`)).body.data.status).toBe('delivered');
    expect((await Trip.findOne().lean()).earnings).toBe(7000);
  });

  it('counts parallel guesses towards the five', async () => {
    const { owner, orders, trip } = await acceptedTrip();
    await owner.post(`/owner/trips/${trip.id}/start`);
    const wrong = deliveryCodeFor(orders[0]) === '0000' ? '1111' : '0000';
    await deliver(owner, trip, 0, wrong);
    const path = `/owner/trips/${trip.id}/stops/${trip.stops[0].id}/complete`;
    await Promise.all(Array.from({ length: 10 }, () => owner.post(path, { code: wrong })));
    expect((await Order.findById(orders[0]).lean()).codeAttempts).toBe(5);
    expect(await Dispute.countDocuments()).toBe(1);
  });

  it('skips a stop and tells the customer', async () => {
    const { owner, a, orders, trip } = await acceptedTrip();
    await owner.post(`/owner/trips/${trip.id}/start`);
    await deliverEmail();
    const skipped = await owner
      .post(`/owner/trips/${trip.id}/stops/${trip.stops[0].id}/skip`, {
        reason: 'Customer not home',
      })
      .expect(200);
    expect(skipped.body.data.currentStopId).toBe(trip.stops[1].id);
    expect((await deliverEmail())[0].text).toMatch('Customer not home');
    expect((await a.get(`/orders/${orders[0]}`)).body.data.status).toBe('cancelled');
  });

  it('aborts a trip and frees everyone who is still waiting', async () => {
    const { owner, orders, trip } = await acceptedTrip();
    await owner.post(`/owner/trips/${trip.id}/start`);
    await deliver(owner, trip, 0, deliveryCodeFor(orders[0]));
    await deliverEmail();
    await owner.post(`/owner/trips/${trip.id}/abort`, { reason: 'Tanker breakdown' }).expect(200);
    expect((await deliverEmail()).map((m) => /Tanker breakdown/.test(m.text))).toEqual([true]);
    expect((await Order.find().sort({ _id: 1 }).lean()).map((o) => o.status)).toEqual([
      'delivered',
      'cancelled',
    ]);
    expect((await Trip.findOne().lean()).earnings).toBe(3500);
  });

  it('lets a customer cancel after acceptance but before departure', async () => {
    const { owner, a, orders, trip } = await acceptedTrip();
    await a.post(`/orders/${orders[0]}/cancel`).expect(200);
    const active = (await owner.get('/owner/trips/active')).body.data.trip;
    expect(active).toMatchObject({ id: trip.id, totalGallons: 1000 });
    await owner.post(`/owner/trips/${trip.id}/start`).expect(200);
    const done = await deliver(owner, active, 1, deliveryCodeFor(orders[1]));
    expect(done.body.data.status).toBe('completed');
  });
});

describe('confirming a delivery', () => {
  async function delivered() {
    const set = await acceptedTrip();
    await set.owner.post(`/owner/trips/${set.trip.id}/start`);
    await deliver(set.owner, set.trip, 0, deliveryCodeFor(set.orders[0]));
    await deliver(set.owner, set.trip, 1, deliveryCodeFor(set.orders[1]));
    await deliverEmail();
    return set;
  }

  it('confirms all gallons with a rating', async () => {
    const { a, orders } = await delivered();
    const path = `/orders/${orders[0]}/confirm`;
    await a.post(path, { received: 'all' }).expect(422);
    expect((await a.post(path, { received: 'all', stars: 4 }).expect(200)).body.data.amount).toBe(
      3500,
    );
    await a.post(path, { received: 'all', stars: 4 }).expect(409);
    expect(await Owner.findOne().lean()).toMatchObject({
      ratingAvg: 4,
      ratingCount: 1,
      reliabilityScore: 96,
    });
    expect(await Payment.findOne().lean()).toMatchObject({ amount: 3500, status: 'collected' });
  });

  it('adjusts the amount, flags the trip and tells the owner about a short delivery', async () => {
    const { a, owner, orders } = await delivered();
    const path = `/orders/${orders[0]}/confirm`;
    await a.post(path, { received: 'less', receivedGallons: 1000 }).expect(422);
    const res = await a
      .post(path, { received: 'less', receivedGallons: 800, stars: 2 })
      .expect(200);
    expect(res.body.data.amount).toBe(2800);
    const trip = await Trip.findOne().lean();
    expect(trip.flags).toHaveLength(1);
    expect(trip.earnings).toBe(6300);
    expect(await Dispute.findOne().lean()).toMatchObject({
      reason: 'short',
      claimedGallons: 800,
      status: 'open',
    });
    expect(await deliverEmail()).toMatchObject([
      { to: owner.email, text: expect.stringContaining('House 12, Lane 4') },
    ]);
    expect((await Owner.findOne().lean()).reliabilityScore).toBeLessThan(60);
    expect((await HomeStats.findOne({ homeId: a.home.id }).lean()).usualGallons).toBe(800);
    expect((await a.get('/orders')).body.data[0]).toMatchObject({ flagged: true, amount: 2800 });
  });

  it('charges nothing when nothing arrived, and drops it from the statistics', async () => {
    const { a, orders } = await delivered();
    await a
      .post(`/orders/${orders[0]}/confirm`, { received: 'none', note: 'Nobody came' })
      .expect(200);
    expect(await Payment.findOne().lean()).toMatchObject({ amount: 0, status: 'waived' });
    expect(await HomeStats.exists({ homeId: a.home.id })).toBeNull();
  });

  it('reminds after two hours and closes after 24', async () => {
    const { a, orders } = await delivered();
    const start = now().getTime();
    const after = (h) => new Date(start + h * 3600_000 + 1000).toISOString();
    await tick(after(1));
    expect(await deliverEmail()).toHaveLength(0);
    await tick(after(2));
    expect(await deliverEmail()).toHaveLength(2);
    await tick(after(3));
    expect(await deliverEmail()).toHaveLength(0);
    await tick(after(24));
    expect((await a.get(`/orders/${orders[0]}`)).body.data).toMatchObject({
      status: 'auto_closed',
      amount: 3500,
    });
    expect(await Payment.countDocuments({ status: 'collected' })).toBe(2);
  });
});
