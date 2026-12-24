import { createRoutes } from '../../lib/route.js';
import {
  acceptPoolSchema,
  completeStopSchema,
  idParams,
  reasonBody,
  stopParams,
} from '../../shared/index.js';
import { once } from '../orders/idempotency.js';
import { loadOwner } from '../owners/owners.service.js';
import { audit } from '../system/audit.js';
import {
  abortTrip,
  acceptPool,
  arriveAtStop,
  completeStop,
  declinePool,
  ownTrip,
  skipStop,
  startFilling,
  startTrip,
} from './trips.service.js';
import { activeTripView, requestsView, tripView } from './trips.view.js';

const routes = createRoutes('/owner', { tag: 'Owner trips', roles: ['owner'], use: [loadOwner()] });
const view = async (owner, id) => tripView(await ownTrip(owner, id));

routes.get('/requests', { summary: 'Requests waiting for an answer' }, ({ owner }) =>
  requestsView(owner),
);
routes.post(
  '/pools/:id/accept',
  { params: idParams, body: acceptPoolSchema, summary: 'Accept a request and create the trip' },
  async ({ owner, params, body, req }) => {
    const trip = await acceptPool(owner, params.id, body);
    await audit(req, 'pool.accept', 'pool', params.id);
    return tripView(trip);
  },
);
routes.post(
  '/pools/:id/decline',
  { params: idParams, body: reasonBody, summary: 'Decline a request' },
  async ({ owner, params, body, req }) => {
    await declinePool(owner, params.id, body.reason);
    await audit(req, 'pool.decline', 'pool', params.id, undefined, body);
    return { declined: true };
  },
);
routes.get('/trips/active', { summary: 'Active trip with stops' }, ({ owner }) =>
  activeTripView(owner),
);
routes.get(
  '/trips/:id',
  { params: idParams, summary: 'One trip with stops' },
  ({ owner, params }) => view(owner, params.id),
);
routes.post(
  '/trips/:id/start',
  { params: idParams, summary: 'Leave for the first stop' },
  async ({ owner, params }) => {
    await startTrip(owner, params.id);
    return view(owner, params.id);
  },
);
routes.post(
  '/trips/:id/stops/:stopId/arrive',
  { params: stopParams, summary: 'Mark arrived' },
  async ({ owner, params }) => {
    await arriveAtStop(owner, params.id, params.stopId);
    return view(owner, params.id);
  },
);
routes.post(
  '/trips/:id/stops/:stopId/fill',
  { params: stopParams, summary: 'Mark filling' },
  async ({ owner, params }) => {
    await startFilling(owner, params.id, params.stopId);
    return view(owner, params.id);
  },
);
routes.post(
  '/trips/:id/stops/:stopId/complete',
  {
    params: stopParams,
    body: completeStopSchema,
    summary: 'Check the code and complete. Accepts an Idempotency-Key header',
  },
  ({ owner, params, body, req }) =>
    once(req, async () => {
      await completeStop(owner, params.id, params.stopId, body.code);
      return view(owner, params.id);
    }),
);
routes.post(
  '/trips/:id/stops/:stopId/skip',
  { params: stopParams, body: reasonBody, summary: 'Skip a stop with a reason' },
  async ({ owner, params, body, req }) => {
    await skipStop(owner, params.id, params.stopId, body.reason);
    await audit(req, 'stop.skip', 'stop', params.stopId, undefined, body);
    return view(owner, params.id);
  },
);
routes.post(
  '/trips/:id/abort',
  { params: idParams, body: reasonBody, summary: 'Stop the whole trip with a reason' },
  async ({ owner, params, body, req }) => {
    await abortTrip(owner, params.id, body.reason);
    await audit(req, 'trip.abort', 'trip', params.id, undefined, body);
    return view(owner, params.id);
  },
);

export default routes;
