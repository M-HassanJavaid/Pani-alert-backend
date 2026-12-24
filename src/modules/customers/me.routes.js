import { AppError } from '../../lib/errors.js';
import { createRoutes } from '../../lib/route.js';
import { Owner } from '../../models/owners.js';
import { CustomerProfile, Home, User } from '../../models/people.js';
import { consentPatchSchema, mePatchSchema, emailChangeSchema } from '../../shared/index.js';
import { consumeOtp } from '../auth/auth.service.js';
import { homeView } from '../homes/homes.service.js';
import { updateConsent } from './consents.js';

const routes = createRoutes('/me', { tag: 'Profile', roles: 'any' });

async function meView(userId) {
  const user = await User.findById(userId).lean();
  const me = {
    id: user._id,
    email: user.email,
    phone: user.phone ?? null,
    role: user.role,
    name: user.name ?? null,
    language: user.language,
  };
  if (user.role === 'customer') {
    const profile = await CustomerProfile.findOne({ userId }).lean();
    const home =
      profile.defaultHomeId &&
      (await Home.findById(profile.defaultHomeId).populate('areaId').lean());
    me.emailReminders = profile.remindersEnabled;
    me.home = home ? homeView(home) : null;
  }
  if (user.role === 'owner') {
    const owner = await Owner.findOne({ userId }).lean();
    me.owner = { id: owner._id, businessName: owner.businessName, status: owner.status };
  }
  return me;
}

routes.get('', { summary: 'Current user and profile' }, ({ user }) => meView(user._id));

routes.patch(
  '',
  { body: mePatchSchema, summary: 'Update name, contact number or language' },
  async ({ user, body }) => {
    await User.updateOne({ _id: user._id }, body);
    return meView(user._id);
  },
);

routes.patch(
  '/consents',
  { body: consentPatchSchema, roles: ['customer'], summary: 'Turn email reminders on or off' },
  async ({ user, body, req }) => {
    await updateConsent({
      userId: user._id,
      optIn: body.emailReminders,
      source: 'profile',
      ip: req.ip,
    });
    return meView(user._id);
  },
);

routes.post(
  '/email',
  { body: emailChangeSchema, summary: 'Change email after checking a code sent to the new one' },
  async ({ user, body }) => {
    const taken = () => new AppError('EMAIL_TAKEN', 'That email address already has an account.');
    if (await User.exists({ email: body.email })) throw taken();
    await consumeOtp({ email: body.email, purpose: 'email_change', code: body.code });
    try {
      await User.updateOne({ _id: user._id }, { email: body.email, emailVerifiedAt: new Date() });
    } catch (err) {
      if (err.code === 11000) throw taken();
      throw err;
    }
    return meView(user._id);
  },
);

export default routes;
