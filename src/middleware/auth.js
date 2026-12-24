import jwt from 'jsonwebtoken';
import { env, isProduction } from '../config/env.js';
import { AppError, forbidden } from '../lib/errors.js';
import { hitLocalLimit } from '../lib/rateLimit.js';
import { User } from '../models/people.js';

const GENERAL_LIMIT_PER_MINUTE = 120;

export const signAccessToken = (user) =>
  jwt.sign({ role: user.role }, env.JWT_ACCESS_SECRET, {
    subject: String(user._id),
    expiresIn: '15m',
  });

/** @param {string[] | null} roles null allows any signed-in user */
export const requireAuth = (roles) => async (req, _res, next) => {
  const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
  let claims;
  try {
    claims = jwt.verify(token ?? '', env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });
  } catch {
    throw new AppError('UNAUTHENTICATED', 'Please sign in again.');
  }
  // Read the user every time so that blocking someone takes effect at once.
  const user = await User.findById(claims.sub).lean();
  if (!user || user.status !== 'active')
    throw new AppError('UNAUTHENTICATED', 'Please sign in again.');
  if (roles && !roles.includes(user.role)) throw forbidden();
  hitLocalLimit(`user:${user._id}`, GENERAL_LIMIT_PER_MINUTE);
  req.user = user;
  next();
};

/**
 * CSRF guard for the routes that trust a cookie. Another site cannot add a custom header
 * without a CORS preflight, which only APP_URL passes.
 */
export function requireSameSite(req, _res, next) {
  const origin = req.get('origin');
  const localDev = !isProduction && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin ?? '');
  const originOk = !origin || localDev || origin === new URL(env.APP_URL).origin;
  if (req.get('x-paani-csrf') !== '1' || !originOk) throw forbidden();
  next();
}
