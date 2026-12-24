import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.js';
import { runDueJobs } from '../src/jobs/schedule.js';
import { now, setClock } from '../src/lib/clock.js';
import { deliveryCodeFor } from '../src/lib/crypto.js';
import { Forecast, ForecastOutcome, Order, Pool } from '../src/models/orders.js';
import { Owner } from '../src/models/owners.js';
import { CustomerProfile, Home, User } from '../src/models/people.js';
import { rebuildHomeStats } from '../src/modules/stats/stats.service.js';
import { DAY_MS } from '../src/shared/index.js';
import { app, deliverEmail, makeArea, makeCustomer, makeOwner, north, tokenIn } from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();
const EVENING = '2027-01-06T13:00:00.000Z';
let serial = 0;

/** Finished deliveries `daysAgo` days before now, without going through the whole flow. */
async function history(owner, customer, daysAgo, gallons = 1000) {
  const home = await Home.findById(customer.home.id).lean();
  for (const days of daysAgo) {
    const at = new Date(now().getTime() - days * DAY_MS);
    serial += 1;
    await Order.create({
      number: `T-${serial}`,
      customerId: home.customerId,
      homeId: home._id,
      ownerId: owner.owner._id,
      poolId: home._id,
      gallons,
      windowStart: at,
      windowEnd: at,
      mode: 'solo',
      source: 'web',
      status: 'confirmed',
      quote: {
        pricePer1000: 3200,
        deliveryCharge: 600,
        poolGallonsAtQuote: gallons,
        subtotal: 3200,
        deliveryShare: 600,
        total: 3800,
        officialRef: 1560,
        savedVsSolo: 0,
      },
      deliveryShare: 600,
      total: 3800,
      finalAmount: 3800,
      deliveredGallons: gallons,
      deliveredAt: at,
      codeHash: 'x',
    });
  }
  await rebuildHomeStats(owner.owner._id, home._id);
}

const post = (path, body) => request(app).post(`/api/v1/email${path}`).send(body);
const tick = async (iso) => {
  setClock(new Date(iso));
  await runDueJobs(jobs);
};

let area, owner;
beforeEach(async () => {
  area = await makeArea();
  owner = await makeOwner(area);
});

describe('joining from an email (AC 3)', () => {
  async function alerted() {
    const [a, b] = [
      await makeCustomer(area),
      await makeCustomer(area, { at: north(100), houseNo: '14' }),
    ];
    const res = await a
      .post('/orders', { homeId: a.home.id, gallons: 1000, windowStart: EVENING, mode: 'pool' })
      .expect(201);
    const alert = (await deliverEmail()).find((m) => m.purpose === 'neighbour_alert');
    return { a, b, order: res.body.data, token: tokenIn(alert, 'join') };
  }

  it('shows the offer first, then adds 1,000 gallons to the pool and emails the booking', async () => {
    const { a, b, order, token } = await alerted();
    const preview = await post('/preview', { token }).expect(200);
    expect(preview.body.data).toMatchObject({
      state: 'open',
      offer: { gallons: 1000, total: 3500, windowStart: EVENING },
    });
    // Looking changes nothing: mail scanners open links too.
    expect(await Order.countDocuments()).toBe(1);
    await post('/order', { token, action: 'join', expectedTotal: 3500 }).expect(200);
    const mail = (await deliverEmail()).find((m) => m.to === b.email);
    const mine = await Order.findOne({ source: 'email' }).lean();
    expect(mine).toMatchObject({ gallons: 1000, mode: 'pool', total: 3500 });
    expect(String(mine.poolId)).toBe(order.pool.id);
    expect(mail.subject).toBe('You joined the trip');
    expect(mail.text).toContain('1,000 gal, Wed 6 Jan, 6–8 pm. You pay Rs 3,500 cash');
    expect(mail.text).toContain(`Delivery code: ${deliveryCodeFor(mine._id)}`);
    const seen = (await a.get(`/orders/${order.id}`)).body.data;
    expect(seen.price.total).toBe(3500);
    expect(seen.alerts[0]).toMatchObject({ label: 'House 14, Lane 4', joinedGallons: 1000 });
  });

  it('books once however often the button is pressed', async () => {
    const { token } = await alerted();
    const codes = await Promise.all(
      [1, 2, 3].map(async () => (await post('/order', { token, action: 'join' })).status),
    );
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(await Order.countDocuments({ source: 'email' })).toBe(1);
    expect((await post('/preview', { token })).body.data.state).toBe('used');
  });

  it('says so when the trip is full or the offer has expired, and can be retried', async () => {
    const { token } = await alerted();
    await Pool.updateOne({}, { filledGallons: 2500 });
    expect((await post('/preview', { token })).body.data).toMatchObject({
      state: 'unavailable',
      message: 'That trip is full.',
    });
    const full = await post('/order', { token, action: 'join' }).expect(409);
    expect(full.body.error.code).toBe('ORDER_POOL_FULL');
    await Pool.updateOne({}, { filledGallons: 1000 });
    setClock(new Date(now().getTime() + 25 * 3600_000));
    expect((await post('/preview', { token })).body.data.state).toBe('expired');
    expect((await post('/order', { token, action: 'join' }).expect(410)).body.error.code).toBe(
      'OFFER_EXPIRED',
    );
  });

  it('refuses changed tokens, tokens for another job and blocked people', async () => {
    const { b, token } = await alerted();
    await post('/order', { token: `${token.slice(0, -1)}!`, action: 'join' }).expect(404);
    await post('/consent', { token, emailReminders: false }).expect(404);
    await post('/order', { token, action: 'order' }).expect(404);
    await User.updateOne({ email: b.email }, { status: 'blocked' });
    await post('/order', { token, action: 'join' }).expect(404);
  });

  it('works the same from the Messages page, but only for the recipient', async () => {
    const { a, b } = await alerted();
    const [message] = (await b.get('/messages').expect(200)).body.data;
    expect(message.buttons).toMatchObject([{ label: 'Join this trip', action: 'join' }]);
    await a.post(`/messages/${message.id}/act`, { action: 'join' }).expect(404);
    await b.post(`/messages/${message.id}/act`, { action: 'join' }).expect(200);
    const after = (await b.get('/messages')).body.data.find((m) => m.id === message.id);
    expect(after.buttons).toEqual([]);
    expect(await Order.countDocuments({ source: 'email' })).toBe(1);
  });
});

describe('stopping and restarting emails (AC 6)', () => {
  it('stops queued and future reminders and alerts at once', async () => {
    const [a, b] = [await makeCustomer(area), await makeCustomer(area, { at: north(100) })];
    await history(owner, b, [18, 9]);
    const order = { homeId: a.home.id, gallons: 1000, mode: 'pool' };
    const first = await a.post('/orders', { ...order, windowStart: EVENING });
    const mails = await deliverEmail();
    const alert = mails.find((m) => m.purpose === 'neighbour_alert');
    const token = tokenIn(alert, 'stop');
    // Sign-in codes and order updates are not optional, so they carry no stop link.
    expect(
      tokenIn(
        mails.find((m) => m.purpose === 'otp'),
        'stop',
      ),
    ).toBeUndefined();
    await a.post(`/orders/${first.body.data.id}/cancel`).expect(200);
    await a.post('/orders', { ...order, windowStart: '2027-01-07T13:00:00.000Z' }).expect(201);
    await post('/consent', { token, emailReminders: false }).expect(200);
    expect((await deliverEmail()).filter((m) => m.to === b.email)).toEqual([]);
    const res = await owner.post('/owner/reminders/send', { homeIds: [b.home.id] }).expect(200);
    expect(res.body.data.results[0]).toMatchObject({ sent: false, code: 'EMAIL_NO_CONSENT' });
    expect((await b.get('/me')).body.data.emailReminders).toBe(false);
    await post('/consent', { token, emailReminders: true }).expect(200);
    expect((await b.get('/me')).body.data.emailReminders).toBe(true);
    // The mail app's own unsubscribe button posts a form to the header's address.
    const oneClick = /<.*\/api\/v1(.*)>/.exec(alert.headers['List-Unsubscribe'])[1];
    await request(app)
      .post(`/api/v1${oneClick}`)
      .type('form')
      .send('List-Unsubscribe=One-Click')
      .expect(200);
    expect((await b.get('/me')).body.data.emailReminders).toBe(false);
  });
});

describe('reminders', () => {
  it('sends one per cycle, and its button books the usual gallons', async () => {
    const c = await makeCustomer(area);
    await User.updateOne({ email: c.email }, { name: 'Ahmed Raza' });
    await history(owner, c, [26, 17, 8]);
    await deliverEmail();
    const send = () => owner.post('/owner/reminders/send', { homeIds: [c.home.id] }).expect(200);
    expect((await send()).body.data).toMatchObject({ sent: 1, queuedUntil: null });
    expect((await send()).body.data.results[0].code).toBe('EMAIL_REMINDER_ALREADY_SENT');
    const [mail] = await deliverEmail();
    expect(mail.text).toMatch(
      'Salaam Ahmed, your tank may run low by Thursday (last delivery 8 days ago).\nAl-Noor Tankers can bring 1,000 gal on Thu 7 Jan, 6–8 pm',
    );
    const token = tokenIn(mail, 'order');
    await post('/order', { token, action: 'order' }).expect(200);
    const order = await Order.findOne({ source: 'email' }).lean();
    expect(order).toMatchObject({ gallons: 1000, windowStart: new Date('2027-01-07T13:00:00Z') });
    expect((await deliverEmail()).find((m) => m.to === c.email).text).toMatch(
      /Booked 1,000 gal[^]*Delivery code: \d{4}/,
    );
  });

  it('links to the order form for another time', async () => {
    const c = await makeCustomer(area);
    await history(owner, c, [17, 8]);
    await owner.post('/owner/reminders/send', { homeIds: [c.home.id] });
    expect((await deliverEmail()).at(-1).text).toMatch(
      'Choose another time: http://localhost:5173/c/order',
    );
  });

  it('go out automatically the evening before the refill day', async () => {
    const [due, later] = [await makeCustomer(area), await makeCustomer(area)];
    await history(owner, due, [17, 8]);
    await history(owner, later, [12, 3]);
    await deliverEmail();
    await tick('2027-01-06T14:00:00Z');
    const reminders = (await deliverEmail()).filter((m) => m.purpose === 'reminder');
    expect(reminders.map((m) => m.to)).toEqual([due.email]);
    await owner.patch('/owner/reminders/auto', { enabled: false }).expect(200);
    await tick('2027-01-09T14:00:00Z');
    expect((await deliverEmail()).filter((m) => m.purpose === 'reminder')).toEqual([]);
  });

  it('offers a slot that its button books', async () => {
    const c = await makeCustomer(area);
    await history(owner, c, [17, 8], 2000);
    const detail = (await owner.get(`/owner/customers/${c.home.id}`).expect(200)).body.data;
    const path = `/owner/customers/${c.home.id}/offer-slot`;
    await owner.post(path, { windowStart: detail.suggestedSlot.start }).expect(200);
    await owner.post(path, { windowStart: detail.suggestedSlot.start }).expect(409);
    const mail = (await deliverEmail()).at(-1);
    expect(mail.text).toMatch(
      'Al-Noor Tankers has a tanker free on Thu 7 Jan, 6–8 pm. Book 2,000 gal with one tap.',
    );
    await post('/order', { token: tokenIn(mail, 'order'), action: 'order' }).expect(200);
    expect(await Order.findOne({ source: 'email' }).lean()).toMatchObject({
      gallons: 2000,
      mode: 'solo',
    });
  });
});

describe('forecast (AC 7)', () => {
  it("respects the owner's level and sends one email a night", async () => {
    const customers = [];
    for (let i = 0; i < 5; i += 1)
      customers.push(await makeCustomer(area, { at: north(i * 10), houseNo: `${i + 1}` }));
    for (const [i, days] of [
      [26, 17, 8],
      [27, 18, 9],
      [28, 19, 10],
      [27, 18, 9],
      [12, 3],
    ].entries())
      await history(owner, customers[i], days);
    await Owner.updateOne({}, { 'forecast.threshold': 80 });
    await deliverEmail();
    await tick('2027-01-06T13:30:00Z');
    await tick('2027-01-06T13:31:00Z');
    expect((await deliverEmail()).filter((m) => m.purpose === 'owner_forecast')).toEqual([]);
    await tick('2027-01-06T14:00:00Z');
    const mail = (await deliverEmail()).filter((m) => m.purpose === 'owner_forecast');
    expect(mail).toHaveLength(1);
    expect(mail[0].to).toBe(owner.email);
    expect(mail[0].text.match(/\(\d+%\)/g)).toHaveLength(3);
    expect(mail[0].text).not.toContain('House 5,');
    expect(await Forecast.countDocuments()).toBe(1);
  });

  it('stays quiet when nobody reaches the level or the email is off', async () => {
    const c = await makeCustomer(area);
    await history(owner, c, [12, 3]);
    await deliverEmail();
    await tick('2027-01-06T14:00:00Z');
    await history(owner, c, [30]);
    await Owner.updateOne({}, { 'forecast.emailEnabled': false });
    await tick('2027-01-07T14:00:00Z');
    expect((await deliverEmail()).filter((m) => m.purpose === 'owner_forecast')).toEqual([]);
  });

  it('labels what really happened a day later', async () => {
    const c = await makeCustomer(area);
    await history(owner, c, [17, 8]);
    await owner.post('/owner/forecast/run').expect(200);
    const profile = await CustomerProfile.findOne().lean();
    await Order.updateOne(
      { customerId: profile._id },
      { createdAt: new Date(now().getTime() + 3600_000) },
      { timestamps: false },
    );
    await Order.collection.updateOne(
      {},
      { $set: { createdAt: new Date(now().getTime() + 3600_000) } },
    );
    await tick('2027-01-07T13:00:00Z');
    expect(await ForecastOutcome.findOne().lean()).toMatchObject({ orderedWithin24h: true });
  });
});

describe('owner insights', () => {
  it("never shows one owner another owner's customers or numbers", async () => {
    const rival = await makeOwner(area);
    const c = await makeCustomer(area);
    await history(owner, c, [17, 8]);
    await history(rival, c, [4]);
    const mine = (await owner.get(`/owner/customers/${c.home.id}`)).body.data;
    expect(mine).toMatchObject({
      deliveries: 2,
      usualGallons: 1000,
      gallonsPerDay: 111,
      probability: 83,
      rough: true,
    });
    expect(JSON.stringify(mine)).not.toContain(c.email);
    const stranger = await makeCustomer(area);
    await owner.get(`/owner/customers/${stranger.home.id}`).expect(404);
    expect((await rival.get('/owner/customers')).body.data[0].cycleDays).toBe(9.1);
  });

  it('lists, searches and sorts customers', async () => {
    const [a, b] = [
      await makeCustomer(area, { houseNo: '9' }),
      await makeCustomer(area, { houseNo: '10' }),
    ];
    await history(owner, a, [17, 8]);
    await history(owner, b, [12, 3]);
    const names = async (query) =>
      (await owner.get(`/owner/customers?${query}`).expect(200)).body.data.map((r) => r.home);
    expect(await names('sort=home&dir=asc')).toEqual(['House 9, Lane 4', 'House 10, Lane 4']);
    expect(await names('')).toEqual(['House 10, Lane 4', 'House 9, Lane 4']);
    expect(await names('q=house%209')).toEqual(['House 9, Lane 4']);
  });

  it('groups homes due soon by day', async () => {
    const [a, b] = [
      await makeCustomer(area, { houseNo: '9' }),
      await makeCustomer(area, { houseNo: '10', emailReminders: false }),
    ];
    await history(owner, a, [30, 21]);
    await history(owner, b, [16, 7]);
    const all = (await owner.get('/owner/due').expect(200)).body.data;
    expect(all.days.map((d) => d.count)).toEqual([1, 0, 1, 0]);
    expect(all.homes.map((h) => [h.home, h.reminder])).toEqual([
      ['House 9, Lane 4', 'not_sent'],
      ['House 10, Lane 4', 'opted_out'],
    ]);
    expect(all.preview).toMatch('Salaam');
    const filtered = (await owner.get(`/owner/due?day=${all.days[2].key}`)).body.data;
    expect(filtered.homes.map((h) => h.home)).toEqual(['House 10, Lane 4']);
  });

  it('shows the dashboard and earnings', async () => {
    const c = await makeCustomer(area);
    await history(owner, c, [9, 0.1]);
    const dash = (await owner.get('/owner/dashboard').expect(200)).body.data;
    expect(dash.today).toMatchObject({ gallons: 1000, earned: 3800 });
    expect(dash.week).toHaveLength(7);
    const earnings = (await owner.get('/owner/earnings?from=2026-12-01&to=2027-01-06').expect(200))
      .body.data;
    expect(earnings.range).toMatchObject({ earned: 7600, gallons: 2000, adjusted: 0 });
    await owner.get('/owner/earnings?from=2027-01-06&to=2026-12-01').expect(422);
    await owner.get('/owner/badges').expect(200);
    await owner.get('/owner/messages').expect(200);
  });
});
