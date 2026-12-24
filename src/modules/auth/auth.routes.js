import { createRoutes } from '../../lib/route.js';
import { requireSameSite } from '../../middleware/auth.js';
import { otpRequestSchema, otpVerifySchema } from '../../shared/index.js';
import {
  refreshCookie,
  refreshSession,
  requestOtp,
  revokeSession,
  verifyOtp,
} from './auth.service.js';

const routes = createRoutes('/auth', { tag: 'Auth', roles: 'public' });
const { name, options } = refreshCookie;
const clientOf = (req) => ({ ip: req.ip, userAgent: req.get('user-agent') });

routes.post(
  '/otp/request',
  { body: otpRequestSchema, summary: 'Send a sign-in code' },
  ({ body, req }) => requestOtp({ ...body, ip: req.ip }),
);

routes.post(
  '/otp/verify',
  { body: otpVerifySchema, summary: 'Check the code and sign in' },
  async ({ body, req, res }) => {
    const { refreshToken, accessToken, isNew, user } = await verifyOtp({
      ...body,
      client: clientOf(req),
    });
    res.cookie(name, refreshToken, options);
    return { accessToken, isNew, role: user.role };
  },
);

routes.post(
  '/refresh',
  { summary: 'Rotate the refresh cookie', before: [requireSameSite] },
  async ({ req, res }) => {
    const { refreshToken, accessToken } = await refreshSession(req.cookies[name], clientOf(req));
    res.cookie(name, refreshToken, options);
    return { accessToken };
  },
);

routes.post('/logout', { summary: 'Sign out', before: [requireSameSite] }, async ({ req, res }) => {
  await revokeSession(req.cookies[name]);
  const { maxAge: _, ...rest } = options;
  res.clearCookie(name, rest);
  return { signedOut: true };
});

export default routes;
