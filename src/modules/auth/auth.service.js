import { randomUUID } from 'node:crypto';
import { env, isProduction } from '../../config/env.js';
import { now } from '../../lib/clock.js';
import { hashOtp, hashToken, randomOtp, randomToken, safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { logger, track } from '../../lib/logger.js';
import { hitLimit } from '../../lib/rateLimit.js';
import { signAccessToken } from '../../middleware/auth.js';
import { Owner } from '../../models/owners.js';
import { CustomerProfile, OtpCode, Session, User } from '../../models/people.js';
import { HOUR_MS, MAX_OTP_ATTEMPTS, MINUTE_MS } from '../../shared/index.js';
import { updateConsent } from '../customers/consents.js';
import { enqueueEmail } from '../email/outbox.js';

const OTP_MINUTES = 5;
const LOCK_MINUTES = 15;
const SESSION_DAYS = 30;
/** Two tabs may refresh together; a token used again this soon is a race, not theft. */
const ROTATION_GRACE_MS = 10_000;
const DEV_OTP = '123456';

async function assertNotLocked(email) {
  const user = await User.findOne({ email }).lean();
  if (user && user.status !== 'active')
    throw new AppError('AUTH_BLOCKED', 'This account is blocked. Please contact support.');
  const locked = await OtpCode.findOne({ email, lockedUntil: { $gt: now() } })
    .sort({ lockedUntil: -1 })
    .lean();
  if (locked) {
    throw new AppError(
      'AUTH_OTP_LOCKED',
      'Too many wrong codes. Please wait before trying again.',
      {
        lockedUntil: locked.lockedUntil.toISOString(),
      },
    );
  }
}

export async function requestOtp({ email, purpose, ip }) {
  await assertNotLocked(email);
  await hitLimit(
    `otp-ip:${ip}`,
    20,
    HOUR_MS,
    'Too many codes requested. Please wait before asking for another.',
  );
  await hitLimit(
    `otp:${email}`,
    5,
    HOUR_MS,
    'Too many codes requested. Please wait before asking for another.',
  );
  const code = randomOtp();
  const time = now();
  const otp = await OtpCode.create({
    email,
    purpose,
    codeHash: hashOtp(email, code),
    attempts: 0,
    expiresAt: new Date(time.getTime() + OTP_MINUTES * MINUTE_MS),
  });
  await enqueueEmail({
    to: email,
    purpose: 'otp',
    template: 'otp',
    vars: { code },
    dedupeKey: `otp:${otp._id}`,
  });
  if (!isProduction)
    logger.info({ email, code, alsoAccepted: DEV_OTP }, 'development sign-in code');
  return { expiresAt: otp.expiresAt };
}

/** Checks the newest code for this address and uses it up. */
export async function consumeOtp({ email, purpose, code }) {
  await assertNotLocked(email);
  const wrong = () =>
    new AppError('AUTH_OTP_INVALID', 'That code does not match. Please try again.');
  const latest = await OtpCode.findOne({
    email,
    purpose,
    consumedAt: null,
    expiresAt: { $gt: now() },
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!latest)
    throw new AppError('AUTH_OTP_INVALID', 'That code has expired. Please ask for a new one.');

  // Count the attempt before comparing, so parallel guesses cannot get past the limit.
  const counted = await OtpCode.findOneAndUpdate(
    { _id: latest._id, consumedAt: null, attempts: { $lt: MAX_OTP_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!counted) throw wrong();
  const ok =
    safeEqual(hashOtp(email, code), counted.codeHash) ||
    (!isProduction && safeEqual(code, DEV_OTP));
  if (ok) {
    const used = await OtpCode.updateOne(
      { _id: latest._id, consumedAt: null },
      { consumedAt: now() },
    );
    if (used.modifiedCount !== 1) throw wrong();
    return;
  }
  if (counted.attempts >= MAX_OTP_ATTEMPTS) {
    const lockedUntil = new Date(now().getTime() + LOCK_MINUTES * MINUTE_MS);
    await OtpCode.updateOne({ _id: latest._id }, { lockedUntil });
    throw new AppError('AUTH_OTP_LOCKED', 'Too many wrong codes. Please wait 15 minutes.', {
      lockedUntil: lockedUntil.toISOString(),
    });
  }
  throw wrong();
}

async function createSession(user, client, familyId = randomUUID()) {
  const token = randomToken();
  await Session.create({
    userId: user._id,
    familyId,
    tokenHash: hashToken(token),
    userAgent: client.userAgent?.slice(0, 200),
    ip: client.ip,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 24 * HOUR_MS),
  });
  return { accessToken: signAccessToken(user), refreshToken: token };
}

/** Signs in, creating a customer account for an address we have not seen. */
export async function verifyOtp({ email, code, emailReminders, inviteToken, client }) {
  await consumeOtp({ email, purpose: 'login', code });
  const time = now();
  let user = await User.findOneAndUpdate(
    { email },
    { $set: { lastLoginAt: time, emailVerifiedAt: time } },
    { returnDocument: 'after' },
  ).lean();
  const isNew = !user;
  if (isNew) {
    user = (
      await User.create({ email, role: 'customer', lastLoginAt: time, emailVerifiedAt: time })
    ).toObject();
  }
  if (user.role === 'customer') {
    const profile = await CustomerProfile.findOne({ userId: user._id }).lean();
    if (!profile) {
      const inviter = inviteToken ? await Owner.findOne({ inviteToken }).lean() : null;
      await CustomerProfile.create({
        userId: user._id,
        preferredOwnerId: inviter?._id,
        inviteToken: inviter ? inviteToken : undefined,
      });
      await updateConsent({
        userId: user._id,
        optIn: emailReminders,
        source: 'signup',
        ip: client.ip,
      });
      track('signup_completed', { userId: user._id });
    }
  }
  return { isNew, user, ...(await createSession(user, client)) };
}

export async function refreshSession(token, client) {
  const expired = () => new AppError('UNAUTHENTICATED', 'Please sign in again.');
  if (!token) throw expired();
  const tokenHash = hashToken(token);
  const time = new Date();
  const current = await Session.findOneAndUpdate(
    { tokenHash, rotatedAt: null, revokedAt: null, expiresAt: { $gt: time } },
    { rotatedAt: time },
  ).lean();
  let session = current;
  if (!session) {
    const old = await Session.findOne({ tokenHash }).lean();
    if (!old || old.revokedAt || old.expiresAt <= time) throw expired();
    if (time - old.rotatedAt > ROTATION_GRACE_MS) {
      await Session.updateMany({ familyId: old.familyId }, { revokedAt: time });
      logger.warn({ userId: old.userId }, 'refresh token reused; session revoked');
      throw expired();
    }
    session = old;
  }
  const user = await User.findById(session.userId).lean();
  if (!user || user.status !== 'active') throw expired();
  return createSession(user, client, session.familyId);
}

export async function revokeSession(token) {
  if (!token) return;
  const session = await Session.findOne({ tokenHash: hashToken(token) }).lean();
  if (session) await Session.updateMany({ familyId: session.familyId }, { revokedAt: new Date() });
}

export const refreshCookie = {
  name: 'paani_refresh',
  options: {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/api/v1/auth',
    domain: env.COOKIE_DOMAIN,
    maxAge: SESSION_DAYS * 24 * HOUR_MS,
  },
};
