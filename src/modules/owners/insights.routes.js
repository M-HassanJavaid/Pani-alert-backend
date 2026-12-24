import { Page, createRoutes } from '../../lib/route.js';
import { Owner } from '../../models/owners.js';
import {
  autoRemindersSchema,
  customersQuerySchema,
  dueQuerySchema,
  earningsQuerySchema,
  forecastQuerySchema,
  homeIdParams,
  offerSlotSchema,
  remindersSendSchema,
} from '../../shared/index.js';
import {
  dueSoon,
  forecastView,
  offerSlot,
  runForecast,
  sendReminders,
} from '../forecast/forecast.service.js';
import { messagesFor } from '../email/messages.routes.js';
import {
  badgeCounts,
  customerDetail,
  customersView,
  dashboardView,
  earningsView,
} from './insights.js';
import { loadOwner } from './owners.service.js';

const routes = createRoutes('/owner', {
  tag: 'Owner insights',
  roles: ['owner'],
  use: [loadOwner()],
});

routes.get('/dashboard', { summary: 'Tiles, flags, top forecast and activity' }, ({ owner }) =>
  dashboardView(owner),
);
routes.get('/badges', { summary: 'Counts for the menu' }, ({ owner }) => badgeCounts(owner));
routes.get(
  '/due',
  { query: dueQuerySchema, summary: 'Homes about to run low' },
  ({ owner, query }) => dueSoon(owner, query),
);
routes.post(
  '/reminders/send',
  { body: remindersSendSchema, summary: 'Send refill reminders' },
  ({ owner, body }) => sendReminders(owner, body.homeIds),
);
routes.patch(
  '/reminders/auto',
  { body: autoRemindersSchema, summary: 'Automatic reminders on or off' },
  async ({ owner, body }) => {
    await Owner.updateOne({ _id: owner._id }, { autoReminders: body.enabled });
    return { autoReminders: body.enabled };
  },
);
routes.get(
  '/forecast',
  { query: forecastQuerySchema, summary: 'Homes likely to order' },
  ({ owner, query }) => forecastView(owner, query.threshold),
);
routes.post(
  '/forecast/run',
  { summary: "Work out and email tonight's forecast now" },
  ({ owner }) => runForecast(owner, { manual: true }),
);
routes.get(
  '/customers',
  { query: customersQuerySchema, summary: 'Search my customers' },
  async ({ owner, query }) => {
    const { rows, total } = await customersView(owner, query);
    return new Page(rows, { page: query.page, limit: query.limit, total });
  },
);
routes.get(
  '/customers/:homeId',
  { params: homeIdParams, summary: 'One home: use, history and chance' },
  ({ owner, params }) => customerDetail(owner, params.homeId),
);
routes.post(
  '/customers/:homeId/offer-slot',
  { params: homeIdParams, body: offerSlotSchema, summary: 'Offer a slot by email' },
  ({ owner, params, body }) => offerSlot(owner, params.homeId, body.windowStart),
);
routes.get(
  '/earnings',
  { query: earningsQuerySchema, summary: 'Totals, chart and trips' },
  ({ owner, query }) => earningsView(owner, query),
);
routes.get('/messages', { summary: 'Emails sent to me' }, ({ user }) => messagesFor(user));

export default routes;
