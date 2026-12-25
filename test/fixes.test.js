import { describe, expect, it } from 'vitest';
import { setClock } from '../src/lib/clock.js';
import { settled } from '../src/lib/later.js';
import { deliveryCodeFor } from '../src/lib/crypto.js';
import { Order } from '../src/models/orders.js';
import { Owner } from '../src/models/owners.js';
import { Home, User } from '../src/models/people.js';
import { EmailMessage } from '../src/models/system.js';
import { settleLockedStop } from '../src/modules/trips/trips.service.js';
import { canStartPool } from '../src/rules/pool.js';
import { calendarDaysBetween } from '../src/rules/refill.js';
import { deliverEmail, makeArea, makeCustomer, makeOwner, north, signIn } from './helpers.js';
import { useDatabase } from './setup.js';

/** One test for each problem found by using the site in a browser. */
useDatabase();
const EVENING = '2027-01-06T13:00:00.000Z';
/** Wednesday 10 pm in Karachi, inside quiet hours. */
const NIGHT = new Date('2027-01-06T17:00:00Z');
const MORNING_8 = '2027-01-07T03:00:00.000Z';
const NOON = '2027-01-07T07:00:00.000Z';

const body = (c, extra) => ({
  homeId: c.home.id,
  gallons: 1000,
  windowStart: EVENING,
  mode: 'pool',
  ...extra,
});
const place = async (c, extra) => (await c.post('/orders', body(c, extra)).expect(201)).body.data;
const accept = async (owner, order, extra) =>
  (await owner.post(`/owner/pools/${order.pool.id}/accept`, extra).expect(200)).body.data;

async function world() {
  const area = await makeArea();
  return { area, owner: await makeOwner(area) };
}
async function signInAdmin() {
  await User.create({ email: 'support@example.com', role: 'admin' });
  return signIn('support@example.com');
}

/** Runs a one-stop trip up to the point where the driver types the code. */
async function atTheGate(owner, order) {
  const trip = await accept(owner, order);
  await owner.post(`/owner/trips/${trip.id}/start`).expect(200);
  const path = `/owner/trips/${trip.id}/stops/${trip.stops[0].id}`;
  await owner.post(`${path}/arrive`).expect(200);
  await owner.post(`${path}/fill`).expect(200);
  return { trip, path };
}

describe('neighbour alerts', () => {
  it('answers before the alerts go out, and says when they are done', async () => {
    const { area } = await world();
    const [a] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    const order = await place(a);
    await settled();
    const after = (await a.get(`/orders/${order.id}`)).body.data;
    expect(after.alertsReady).toBe(true);
    expect(after.alerts).toHaveLength(1);
  });

  it('leaves out homes that already have an order', async () => {
    const { area } = await world();
    const a = await makeCustomer(area);
    const busy = await makeCustomer(area, { at: north(100) });
    await place(busy, { mode: 'solo' });
    await place(a, { mode: 'solo' });
    await settled();
    expect(await EmailMessage.countDocuments({ to: busy.email, purpose: 'neighbour_alert' })).toBe(
      0,
    );
  });

  it('drops a held alert when the trip has finished, or the home has ordered since', async () => {
    const { area, owner } = await world();
    const a = await makeCustomer(area);
    const near = await makeCustomer(area, { at: north(100) });
    const other = await makeCustomer(area, { at: north(120) });
    setClock(NIGHT);
    const order = await place(a, { windowStart: NOON, mode: 'solo' });
    await settled();
    await place(other, { windowStart: NOON, mode: 'solo' });
    const { path } = await atTheGate(owner, order);
    await owner.post(`${path}/complete`, { code: deliveryCodeFor(order.id) }).expect(200);
    await deliverEmail();
    setClock(new Date('2027-01-07T03:00:01Z'));
    const alerts = (await deliverEmail()).filter((m) => m.purpose === 'neighbour_alert');
    // Only the alert about the other, still running, order is left.
    expect(alerts.map((m) => m.to)).toEqual([near.email]);
    const dropped = await EmailMessage.find({ 'refs.orderId': order.id, status: 'failed' }).lean();
    expect(dropped.map((m) => m.error)).toEqual(
      expect.arrayContaining(['Not sent: trip closed', 'Not sent: trip closed']),
    );
  });
});

describe('sharing overnight', () => {
  it('needs an alert to arrive before the trip closes', () => {
    const quiet = { start: 21 * 60 + 30, end: 8 * 60 };
    expect(canStartPool(new Date('2027-01-07T01:00:00Z'), NIGHT, quiet)).toBe(false);
    expect(canStartPool(new Date('2027-01-07T05:00:00Z'), NIGHT, quiet)).toBe(true);
    const evening = new Date('2027-01-06T16:00:00Z');
    expect(canStartPool(new Date('2027-01-07T01:00:00Z'), evening, quiet)).toBe(true);
  });

  it('refuses a new shared trip nobody would hear about, but lets a neighbour join one', async () => {
    const { area } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    setClock(new Date('2027-01-06T16:00:00Z'));
    await place(a, { windowStart: MORNING_8 });
    setClock(NIGHT);
    const joined = await place(b, { windowStart: MORNING_8 });
    expect(joined.pool.members).toHaveLength(2);
    const c = await makeCustomer(area, { at: north(1000) });
    const res = await c.post('/orders/quote', body(c, { windowStart: MORNING_8 })).expect(409);
    expect(res.body.error.code).toBe('ORDER_SHARE_TOO_LATE');
    await c.post('/orders/quote', body(c, { windowStart: NOON })).expect(200);
    await c.post('/orders', body(c, { windowStart: MORNING_8, mode: 'solo' })).expect(201);
  });
});

it('emails the homes in a trip when a neighbour makes it cheaper', async () => {
  const { area } = await world();
  const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
  await place(a);
  await deliverEmail();
  await place(b);
  const drops = (await deliverEmail()).filter((m) => m.subject.startsWith('Your price dropped'));
  expect(drops).toHaveLength(1);
  expect(drops[0]).toMatchObject({ to: a.email, subject: 'Your price dropped to Rs 3,500' });
  expect(drops[0].text).toContain('You now pay Rs 3,500 instead of Rs 3,800.');
});

describe('trips', () => {
  it('asks before a second trip in the same window', async () => {
    const { area, owner } = await world();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    const first = await place(a, { mode: 'solo' });
    const second = await place(b, { mode: 'solo' });
    await accept(owner, first);
    const path = `/owner/pools/${second.pool.id}/accept`;
    expect((await owner.post(path).expect(409)).body.error.code).toBe('TRIP_SAME_WINDOW');
    await owner.post(path, { acceptSameWindow: true }).expect(200);
  });

  it('tells a customer whose stop is locked the same thing everywhere, and emails the outcome', async () => {
    const { area, owner } = await world();
    const a = await makeCustomer(area);
    const order = await place(a);
    const { trip, path } = await atTheGate(owner, order);
    const wrong = deliveryCodeFor(order.id) === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i += 1) await owner.post(`${path}/complete`, { code: wrong });
    expect((await a.get('/orders')).body.data[0].stopLocked).toBe(true);
    expect((await a.get(`/orders/${order.id}`)).body.data.stopLocked).toBe(true);
    expect((await owner.get(`/owner/trips/${trip.id}`)).body.data.supportPhone).toBeTruthy();
    await deliverEmail();
    await settleLockedStop(order.id, 'not_delivered');
    const [mail] = await deliverEmail();
    expect(mail).toMatchObject({ to: a.email, subject: 'Your delivery did not happen' });
  });

  it('counts the gallons the customer confirmed', async () => {
    const { area, owner } = await world();
    const a = await makeCustomer(area);
    const order = await place(a);
    const { trip, path } = await atTheGate(owner, order);
    await owner.post(`${path}/complete`, { code: deliveryCodeFor(order.id) }).expect(200);
    await a
      .post(`/orders/${order.id}/confirm`, { received: 'less', receivedGallons: 800 })
      .expect(200);
    const view = (await owner.get(`/owner/trips/${trip.id}`)).body.data;
    expect(view.deliveredGallons).toBe(800);
  });
});

describe('homes', () => {
  const address = ({ id: _, label: __, area, hasOwner: ___, ...rest }) => ({
    ...rest,
    areaId: area.id,
  });

  it('lets the tank size change during an order, but not the address', async () => {
    const { area } = await world();
    const a = await makeCustomer(area);
    await place(a);
    const path = `/homes/${a.home.id}`;
    await a.patch(path, { ...address(a.home), tankGallons: 2000 }).expect(200);
    await a.patch(path, { ...address(a.home), lane: 'Lane 9' }).expect(409);
  });

  it('saves the name given with the address', async () => {
    const area = await makeArea();
    const a = await makeCustomer(area, { name: 'Maria Ali' });
    expect((await a.get('/me')).body.data.name).toBe('Maria Ali');
  });
});

describe('admin', () => {
  it('turns a customer with a home into an owner only when told to', async () => {
    const { area } = await world();
    const [admin, a] = [await signInAdmin(), await makeCustomer(area)];
    const invite = { email: a.email, businessName: 'Star Water' };
    const order = await place(a);
    const asked = await admin.post('/admin/owners/invite', invite).expect(409);
    expect(asked.body.error.code).toBe('OWNER_IS_CUSTOMER');
    const yes = { ...invite, convertCustomer: true };
    const busy = await admin.post('/admin/owners/invite', yes).expect(409);
    expect(busy.body.error.code).toBe('ORDER_ACTIVE_EXISTS');
    await a.post(`/orders/${order.id}/cancel`).expect(200);
    await admin.post('/admin/owners/invite', yes).expect(201);
    expect((await a.get('/me')).body.data).toMatchObject({
      role: 'owner',
      owner: { businessName: 'Star Water', status: 'invited' },
    });
    expect(await Home.countDocuments({ status: 'active' })).toBe(0);
    expect(await Order.countDocuments()).toBe(1);
    expect(await Owner.countDocuments()).toBe(2);
  });

  it('lists people waiting for an area, and gives no score without history', async () => {
    const { area } = await world();
    const [admin, a] = [await signInAdmin(), await makeCustomer(area)];
    await a
      .post('/homes/waitlist', { areaName: 'Block 11', location: { lat: 24.95, lng: 67.1 } })
      .expect(201);
    const waiting = (await admin.get('/admin/waitlist').expect(200)).body;
    expect(waiting.meta.total).toBe(1);
    expect(waiting.data[0]).toMatchObject({ areaName: 'Block 11', email: a.email });
    await a.get('/admin/waitlist').expect(403);
    expect((await admin.get('/admin/owners')).body.data[0].reliabilityScore).toBeNull();
  });
});

it('treats a damaged link as not found instead of a form mistake', async () => {
  const { area } = await world();
  const a = await makeCustomer(area);
  expect((await a.get('/orders/not-an-id').expect(404)).body.error.code).toBe('NOT_FOUND');
  const link = await a.post('/email/preview', { token: 'broken' }).expect(404);
  expect(link.body.error.code).toBe('LINK_INVALID');
  const options = await a.get(`/orders/options?homeId=${a.home.id}&poolId=broken`).expect(200);
  expect(options.body.data.windows).toHaveLength(3);
});

it('counts days the way people do', () => {
  const evening = new Date('2027-01-05T15:00:00Z');
  expect(calendarDaysBetween(evening, new Date('2027-01-06T04:00:00Z'))).toBe(1);
  expect(calendarDaysBetween(evening, new Date('2027-01-05T18:00:00Z'))).toBe(0);
});
