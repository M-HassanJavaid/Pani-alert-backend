import { env } from '../../config/env.js';
import { formatNumber, formatWindow } from '../../shared/index.js';

export const siteUrl = (path = '') => `${env.APP_URL}${path}`;

/** Values most order messages share. */
export const orderVars = (order) => ({
  gal: formatNumber(order.gallons),
  window: formatWindow(order.windowStart, order.windowEnd),
  amount: `Rs ${formatNumber(order.total)}`,
});

/** Refs stored with every message about an order, so support can find the thread. */
export const orderRefs = (order) => ({
  orderId: order._id,
  poolId: order.poolId,
  homeId: order.homeId,
});

export const orderChannel = (id) => `order:${id}`;
export const ownerChannel = (id) => `owner:${id}`;
