import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { CODE_LENGTH, OTP_LENGTH } from '../shared/index.js';

const hmac = (secret, text) => createHmac('sha256', secret).update(text).digest();

export const randomToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export const randomOtp = () => String(randomInt(10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');
export const hashOtp = (email, code) =>
  hmac(env.CODE_SECRET, `otp:${email}:${code}`).toString('hex');

/**
 * The delivery code is derived from the order id and a server secret. Only its hash is stored,
 * yet it can still be shown to the customer again on the tracking page.
 */
export function deliveryCodeFor(orderId) {
  const n = hmac(env.CODE_SECRET, `delivery:${orderId}`).readUInt32BE(0) % 10 ** CODE_LENGTH;
  return String(n).padStart(CODE_LENGTH, '0');
}
export const hashDeliveryCode = (orderId, code) =>
  hmac(env.CODE_SECRET, `delivery-hash:${orderId}:${code}`).toString('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const linkSignature = (scope, id) =>
  hmac(env.CODE_SECRET, `link:${scope}:${id}`).toString('base64url').slice(0, 32);

/** A token for links in one email. Each scope gets its own, so one cannot do the other's job. */
export const linkToken = (scope, id) => `${id}.${linkSignature(scope, id)}`;

/** @returns {string | null} the message id, when the token is genuine */
export function readLinkToken(scope, token) {
  const [id, signature] = token.split('.');
  return /^[a-f0-9]{24}$/.test(id) && safeEqual(signature ?? '', linkSignature(scope, id))
    ? id
    : null;
}
