import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { now, setClock } from '../src/lib/clock.js';
import { deliveryCodeFor } from '../src/lib/crypto.js';
import { User } from '../src/models/people.js';
import { AuditLog, EmailMessage } from '../src/models/system.js';
import { applyRetention } from '../src/modules/system/retention.js';
import { DAY_MS } from '../src/shared/index.js';
import {
  app,
  deliverEmail,
  makeArea,
  makeCustomer,
  makeOwner,
  nextEmail,
  signIn,
} from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();
const EVENING = '2027-01-06T13:00:00.000Z';
let admin, area, owner, customer, order;
beforeEach(async () => {
  const email = nextEmail();
  await User.create({ email, role: 'admin', emailVerifiedAt: now() });
  admin = await signIn(email);
  area = await makeArea();
  owner = await makeOwner(area);
  customer = await makeCustomer(area);
  order = (
    await customer.post('/orders', {
      homeId: customer.home.id,
      gallons: 1000,
      windowStart: EVENING,
      mode: 'solo',
    })
  ).body.data;
});

describe('admin console', () => {
  it('is closed to everyone else', async () => {
    for (const path of [
      '/admin/orders',
      '/admin/emails',
      '/admin/disputes',
      '/admin/owners',
      '/admin/areas',
      '/admin/templates',
    ]) {
      await customer.get(path).expect(403);
      await owner.get(path).expect(403);
      await admin.get(path).expect(200);
    }
  });

  it('finds orders by email, phone, number and home', async () => {
    for (const q of [customer.email, customer.phone, order.number, 'Lane 4', '']) {
      const res = await admin.get(`/admin/orders?q=${encodeURIComponent(q)}`).expect(200);
      expect(res.body.data.map((o) => o.number)).toEqual([order.number]);
      expect(res.body.meta.total).toBe(1);
    }
    expect((await admin.get('/admin/orders?q=.*')).body.data).toEqual([]);
  });

  it('settles a stop locked by wrong codes', async () => {
    const trip = (await owner.post(`/owner/pools/${order.pool.id}/accept`)).body.data;
    const path = `/owner/trips/${trip.id}/stops/${trip.stops[0].id}`;
    await owner.post(`/owner/trips/${trip.id}/start`);
    await owner.post(`${path}/arrive`);
    await owner.post(`${path}/fill`);
    const wrong = deliveryCodeFor(order.id) === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i += 1) await owner.post(`${path}/complete`, { code: wrong });
    const [dispute] = (await admin.get('/admin/disputes?status=open')).body.data;
    expect(dispute.needsOutcome).toBe(true);
    await admin
      .patch(`/admin/disputes/${dispute.id}`, { status: 'resolved', resolution: 'Called both' })
      .expect(422);
    await admin
      .patch(`/admin/disputes/${dispute.id}`, {
        status: 'resolved',
        resolution: 'Called both',
        outcome: 'not_delivered',
      })
      .expect(200);
    expect((await customer.get(`/orders/${order.id}`)).body.data.status).toBe('cancelled');
    expect(await AuditLog.countDocuments({ action: 'dispute.settle' })).toBe(1);
  });

  it('resends messages and hides codes in the log', async () => {
    await owner.post(`/owner/pools/${order.pool.id}/accept`);
    await deliverEmail();
    const log = (await admin.get('/admin/emails?q=order_accepted')).body.data;
    expect(log[0].body).toMatch(/code: \*{4}/);
    await admin.post(`/admin/emails/${log[0].id}/resend`).expect(200);
    expect(await deliverEmail()).toHaveLength(1);
    const otp = await EmailMessage.findOne({ purpose: 'otp' }).lean();
    await admin.post(`/admin/emails/${otp._id}/resend`).expect(409);
  });

  it('invites, suspends and activates owners', async () => {
    const email = nextEmail();
    const invited = await admin
      .post('/admin/owners/invite', { email, businessName: 'Star Water' })
      .expect(201);
    expect((await deliverEmail()).at(-1)).toMatchObject({
      to: email,
      text: expect.stringContaining('Star Water'),
    });
    await admin
      .patch(`/admin/owners/${invited.body.data.id}/status`, { status: 'active' })
      .expect(409);
    await admin
      .post('/admin/owners/invite', { email: customer.email, businessName: 'X' })
      .expect(409);
    await admin
      .patch(`/admin/owners/${owner.owner._id}/status`, { status: 'suspended' })
      .expect(200);
    await owner.get('/owner/requests').expect(403);
  });

  it('blocks a customer', async () => {
    const [row] = (await admin.get('/admin/orders')).body.data;
    await admin.patch(`/admin/users/${row.customer.id}/status`, { status: 'blocked' }).expect(200);
    await customer.get('/me').expect(401);
  });

  it('edits templates with the same placeholders, and uses the new version', async () => {
    const path = '/admin/templates/order_declined';
    await admin.patch(path, { subject: 'Sorry', text: 'Bye {name}' }).expect(422);
    await admin.patch(path, { subject: 'Sorry', text: 'Not this time.' }).expect(200);
    await owner.post(`/owner/pools/${order.pool.id}/decline`, { reason: 'other' }).expect(200);
    const mail = (await deliverEmail()).at(-1);
    expect(mail).toMatchObject({ subject: 'Sorry', text: expect.stringMatching(/^Not this time/) });
    expect(mail.text).toContain('/c/order');
  });

  it('adds and turns off areas', async () => {
    const polygon = {
      type: 'Polygon',
      coordinates: [
        [
          [67.2, 24.9],
          [67.21, 24.9],
          [67.21, 24.91],
          [67.2, 24.9],
        ],
      ],
    };
    const res = await admin.post('/admin/areas', { name: 'Block 9', polygon }).expect(201);
    await admin.post('/admin/areas', { name: 'Block 9', polygon }).expect(409);
    await admin.patch(`/admin/areas/${res.body.data.id}`, { active: false }).expect(200);
    expect((await customer.get('/areas')).body.data.map((a) => a.name)).toEqual(['Block 5']);
  });
});

describe('hardening', () => {
  it('sends security headers', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['content-security-policy']).toMatch("default-src 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('documents every route from its schema', async () => {
    const doc = (await request(app).get('/api/v1/openapi.json').expect(200)).body;
    expect(Object.keys(doc.paths).length).toBeGreaterThan(50);
    expect(
      doc.paths['/orders'].post.requestBody.content['application/json'].schema.required,
    ).toContain('homeId');
    expect(doc.paths['/orders/{id}'].get.parameters[0]).toMatchObject({
      name: 'id',
      in: 'path',
      required: true,
    });
  });

  it('limits ordinary traffic per person', async () => {
    const results = [];
    for (let i = 0; i < 130; i += 1) results.push((await customer.get('/areas')).status);
    expect(results).toContain(429);
  });

  it('clears email text after a year and keeps the record', async () => {
    const before = await EmailMessage.countDocuments();
    setClock(new Date(now().getTime() + 367 * DAY_MS));
    await applyRetention(now());
    expect(await EmailMessage.countDocuments()).toBe(before);
    expect(await EmailMessage.countDocuments({ body: { $ne: '' } })).toBe(0);
  });
});
