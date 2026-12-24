import { createRoutes } from '../../lib/route.js';
import { Area, WaitlistEntry } from '../../models/people.js';
import { toPoint } from '../../rules/geo.js';
import { homePatchSchema, homeSchema, idParams, waitlistSchema } from '../../shared/index.js';
import { createHome, nearbyPools, refillEstimate, updateHome } from './homes.service.js';

export const homeRoutes = createRoutes('/homes', { tag: 'Homes', roles: ['customer'] });

homeRoutes.post(
  '',
  { body: homeSchema, status: 201, summary: 'Save a home (checks the service area)' },
  ({ user, body }) => createHome(user, body),
);
homeRoutes.post(
  '/waitlist',
  { body: waitlistSchema, status: 201, summary: 'Ask to be told when an area is served' },
  async ({ user, body }) => {
    await WaitlistEntry.updateOne(
      { userId: user._id },
      { areaName: body.areaName, location: toPoint(body.location) },
      { upsert: true },
    );
    return { joined: true };
  },
);
homeRoutes.patch(
  '/:id',
  { params: idParams, body: homePatchSchema, summary: 'Edit an address, tank size or pin' },
  ({ user, params, body }) => updateHome(user, params.id, body),
);
homeRoutes.get(
  '/:id/refill',
  { params: idParams, summary: 'Refill estimate and tank level' },
  ({ user, params }) => refillEstimate(user, params.id),
);
homeRoutes.get(
  '/:id/nearby-pools',
  { params: idParams, summary: 'Open trips within reach' },
  ({ user, params }) => nearbyPools(user, params.id),
);

export const areaRoutes = createRoutes('/areas', { tag: 'Homes', roles: 'any' });
areaRoutes.get('', { summary: 'Areas we serve' }, async () => {
  const areas = await Area.find({ active: true }).sort({ name: 1 }).lean();
  return areas.map((a) => ({ id: a._id, name: a.name, city: a.city, polygon: a.polygon }));
});
