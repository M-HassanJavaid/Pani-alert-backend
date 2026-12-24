import { createRoutes } from '../../lib/route.js';
import { ownerSettingsPatchSchema, ownerSetupSchema, priceSchema } from '../../shared/index.js';
import { audit } from '../system/audit.js';
import {
  addPrice,
  currentPrice,
  loadOwner,
  settingsView,
  setupOwner,
  updateSettings,
} from './owners.service.js';

export const ownerSetupRoutes = createRoutes('/owner', {
  tag: 'Owner setup',
  roles: ['owner'],
  use: [loadOwner(['invited', 'active', 'paused'])],
});

ownerSetupRoutes.post(
  '/setup',
  { body: ownerSetupSchema, summary: 'Finish onboarding: tanker, areas and prices' },
  ({ owner, body }) => setupOwner(owner, body),
);
ownerSetupRoutes.get('/settings', { summary: 'Tanker, areas, prices and alerts' }, ({ owner }) =>
  settingsView(owner._id),
);

export const ownerRoutes = createRoutes('/owner', {
  tag: 'Owner setup',
  roles: ['owner'],
  use: [loadOwner()],
});

ownerRoutes.patch(
  '/settings',
  { body: ownerSettingsPatchSchema, summary: 'Update tanker, areas, alerts, or pause service' },
  async ({ owner, body, req }) => {
    const after = await updateSettings(owner, body);
    await audit(req, 'owner.settings', 'owner', owner._id, undefined, body);
    return after;
  },
);
ownerRoutes.post(
  '/prices',
  { body: priceSchema, status: 201, summary: 'New price list, for new orders only' },
  async ({ owner, body, req }) => {
    const before = await currentPrice(owner._id);
    await addPrice(owner._id, body);
    await audit(req, 'owner.prices', 'owner', owner._id, before, body);
    return settingsView(owner._id);
  },
);
