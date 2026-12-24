import admin from './admin/admin.routes.js';
import auth from './auth/auth.routes.js';
import me from './customers/me.routes.js';
import { areaRoutes, homeRoutes } from './homes/homes.routes.js';
import { orderRoutes, poolRoutes } from './orders/orders.routes.js';
import insights from './owners/insights.routes.js';
import { ownerRoutes, ownerSetupRoutes } from './owners/owner.routes.js';
import { emailLinkRoutes, messageRoutes } from './email/messages.routes.js';
import trips from './trips/trips.routes.js';

export const apiRoutes = [
  auth,
  me,
  homeRoutes,
  areaRoutes,
  orderRoutes,
  poolRoutes,
  messageRoutes,
  emailLinkRoutes,
  // Setup first: it lets owners in before they have finished onboarding.
  ownerSetupRoutes,
  ownerRoutes,
  trips,
  insights,
  admin,
];
