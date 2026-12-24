import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setClock, now } from '../src/lib/clock.js';
import { Consent, Home, OtpCode, User } from '../src/models/people.js';
import { EmailMessage } from '../src/models/system.js';
import {
  HERE,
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
const post = (path, body) => request(app).post(`/api/v1${path}`).send(body);

describe('foundation', () => {
  it('reports health and adds a request id', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body.data).toEqual({ status: 'ok', database: true });
    expect(res.headers['x-request-id']).toBeTruthy();
  });
  it('uses one error shape', async () => {
    const missing = await request(app).get('/api/v1/nowhere').expect(404);
    expect(missing.body.error).toMatchObject({ code: 'NOT_FOUND', details: {} });
    const invalid = await post('/auth/otp/request', { email: '12' }).expect(422);
    expect(invalid.body.error.details.fields.email).toMatch('name@example.com');
    const broken = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('content-type', 'application/json')
      .send('{')
      .expect(422);
    expect(broken.body.error.code).toBe('VALIDATION');
  });
});

describe('sign in', () => {
  it('emails a code, stores only its hash and hides it after sending', async () => {
    const email = nextEmail();
    await post('/auth/otp/request', { email }).expect(200);
    const [mail] = await deliverEmail();
    const code = /\d{6}/.exec(mail.text)[0];
    const stored = await OtpCode.findOne({ email }).lean();
    expect(stored.codeHash).not.toContain(code);
    expect((await EmailMessage.findOne({ to: email }).lean()).body).not.toContain(code);
    const res = await post('/auth/otp/verify', { email, code }).expect(200);
    expect(res.body.data).toMatchObject({ isNew: true, role: 'customer' });
    expect(res.headers['set-cookie'][0]).toMatch(/HttpOnly.*SameSite=Lax/);
    // A code works once.
    await post('/auth/otp/verify', { email, code }).expect(400);
  });

  it('logs the exact consent wording', async () => {
    await signIn(undefined, { emailReminders: false });
    const consents = await Consent.find().lean();
    expect(consents.map((c) => [c.scope, c.action])).toEqual([
      ['reminders', 'opt_out'],
      ['neighbour_alerts', 'opt_out'],
    ]);
    expect(consents[0].text).toMatch('link in each email');
  });

  it('locks an address for 15 minutes after five wrong codes', async () => {
    const email = nextEmail();
    await post('/auth/otp/request', { email });
    for (let i = 0; i < 4; i += 1)
      await post('/auth/otp/verify', { email, code: '000000' }).expect(400);
    const fifth = await post('/auth/otp/verify', { email, code: '000000' }).expect(429);
    expect(fifth.body.error.code).toBe('AUTH_OTP_LOCKED');
    await post('/auth/otp/verify', { email, code: '123456' }).expect(429);
    await post('/auth/otp/request', { email }).expect(429);
    setClock(new Date(now().getTime() + 16 * 60_000));
    await signIn(email);
  });

  it('allows five codes an hour per address', async () => {
    const email = nextEmail();
    for (let i = 0; i < 5; i += 1) await post('/auth/otp/request', { email }).expect(200);
    const res = await post('/auth/otp/request', { email }).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('expires codes after five minutes', async () => {
    const email = nextEmail();
    await post('/auth/otp/request', { email });
    setClock(new Date(now().getTime() + 5 * 60_000 + 1000));
    await post('/auth/otp/verify', { email, code: '123456' }).expect(400);
  });

  it('keeps blocked people out at once', async () => {
    const user = await signIn();
    await User.updateOne({ email: user.email }, { status: 'blocked' });
    await user.get('/me').expect(401);
    const res = await post('/auth/otp/request', { email: user.email }).expect(403);
    expect(res.body.error.code).toBe('AUTH_BLOCKED');
  });
});

describe('sessions', () => {
  const refresh = (cookie, headers = { 'x-paani-csrf': '1' }) =>
    request(app).post('/api/v1/auth/refresh').set('cookie', cookie).set(headers);
  const cookieFrom = (res) => res.headers['set-cookie'][0].split(';')[0];

  it('rotates the refresh token and signs out', async () => {
    const { res } = await signIn();
    const next = await refresh(cookieFrom(res)).expect(200);
    expect(cookieFrom(next)).not.toBe(cookieFrom(res));
    await request(app)
      .post('/api/v1/auth/logout')
      .set({ cookie: cookieFrom(next), 'x-paani-csrf': '1' })
      .expect(200);
    await refresh(cookieFrom(next)).expect(401);
  });

  it('revokes the whole session when an old token is reused later', async () => {
    const { res } = await signIn();
    const next = await refresh(cookieFrom(res)).expect(200);
    const { Session } = await import('../src/models/people.js');
    await Session.updateMany(
      { rotatedAt: { $ne: null } },
      { rotatedAt: new Date(Date.now() - 60_000) },
    );
    await refresh(cookieFrom(res)).expect(401);
    await refresh(cookieFrom(next)).expect(401);
  });

  it('refuses cookie routes without the CSRF header or from another site', async () => {
    const { res } = await signIn();
    await refresh(cookieFrom(res), {}).expect(403);
    await refresh(cookieFrom(res), { 'x-paani-csrf': '1', origin: 'https://evil.example' }).expect(
      403,
    );
  });
});

describe('homes', () => {
  const body = (area, extra = {}) => ({
    areaId: String(area._id),
    lane: 'Lane 4',
    houseNo: '12',
    type: 'house',
    tankGallons: 1000,
    location: HERE,
    phone: '0300-1234567',
    ...extra,
  });

  it('saves a home and links the owner who serves the area', async () => {
    const area = await makeArea();
    await makeOwner(area);
    const customer = await makeCustomer(area);
    expect(customer.home).toMatchObject({
      label: 'House 12, Lane 4',
      hasOwner: true,
      location: HERE,
    });
    const me = await customer.get('/me').expect(200);
    expect(me.body.data.home.id).toBe(customer.home.id);
  });

  it('needs a contact number once', async () => {
    const area = await makeArea();
    const customer = await signIn();
    const res = await customer.post('/homes', body(area, { phone: undefined })).expect(422);
    expect(res.body.error.details.fields.phone).toMatch('0300-1234567');
    await customer.post('/homes', body(area)).expect(201);
    expect((await customer.get('/me')).body.data.phone).toBe('+923001234567');
    await customer.post('/homes', body(area, { phone: undefined })).expect(201);
  });

  it('prefers the owner who sent the invite link', async () => {
    const area = await makeArea();
    await makeOwner(area);
    const inviter = await makeOwner(area);
    const customer = await signIn(undefined, { inviteToken: inviter.owner.inviteToken });
    await customer.post('/homes', body(area)).expect(201);
    expect((await Home.findOne().lean()).ownerId).toEqual(inviter.owner._id);
  });

  it('refuses a pin outside the service area and offers the waitlist', async () => {
    const area = await makeArea();
    const customer = await signIn();
    const far = { lat: 24.8, lng: 67.0 };
    const res = await customer.post('/homes', body(area, { location: far })).expect(422);
    expect(res.body.error.code).toBe('HOME_OUTSIDE_AREA');
    await customer.post('/homes/waitlist', { location: far, areaName: 'Clifton' }).expect(201);
  });

  it('refuses a pin in a different area from the one chosen', async () => {
    const [five, seven] = [await makeArea(), await makeArea('Block 7', { lat: 24.96, lng: 67.09 })];
    const customer = await signIn();
    const res = await customer.post('/homes', body(seven)).expect(422);
    expect(res.body.error.code).toBe('HOME_AREA_MISMATCH');
    expect(five.name).toBe('Block 5');
  });

  it('archives the old home when someone moves', async () => {
    const area = await makeArea();
    const customer = await makeCustomer(area);
    const res = await customer
      .patch(`/homes/${customer.home.id}`, { houseNo: '40', moved: true })
      .expect(200);
    expect(res.body.data.id).not.toBe(customer.home.id);
    expect((await Home.findById(customer.home.id).lean()).status).toBe('archived');
  });

  it('hides homes that belong to someone else, and customer routes from owners', async () => {
    const area = await makeArea();
    const [a, b] = [await makeCustomer(area), await makeCustomer(area)];
    await b.patch(`/homes/${a.home.id}`, { houseNo: '1' }).expect(404);
    await b.get(`/homes/${a.home.id}/refill`).expect(404);
    const owner = await makeOwner(area);
    await owner.post('/homes', body(area)).expect(403);
    await request(app).get('/api/v1/me').expect(401);
  });

  it('changes reminders and email address from the profile', async () => {
    const area = await makeArea();
    const customer = await makeCustomer(area);
    await customer.patch('/me/consents', { emailReminders: false }).expect(200);
    expect((await Home.findById(customer.home.id).lean()).emailConsent).toBe(false);
    const email = nextEmail();
    await customer.post('/me/email', { email, code: '123456' }).expect(400);
    await post('/auth/otp/request', { email, purpose: 'email_change' }).expect(200);
    const res = await customer.post('/me/email', { email, code: '123456' }).expect(200);
    expect(res.body.data.email).toBe(email);
  });
});
