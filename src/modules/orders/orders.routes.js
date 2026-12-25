import { isServerless } from '../../config/env.js';
import { subscribe } from '../../lib/live.js';
import { track } from '../../lib/logger.js';
import { Page, createRoutes } from '../../lib/route.js';
import { Order } from '../../models/orders.js';
import {
  ACTIVE_ORDER_STATUSES,
  confirmSchema,
  idParams,
  optionsQuerySchema,
  orderSchema,
  ordersQuerySchema,
  quoteSchema,
} from '../../shared/index.js';
import { confirmDelivery } from '../confirmations/confirmations.service.js';
import { profileOf } from '../homes/homes.service.js';
import { once } from './idempotency.js';
import { orderChannel } from './messages.js';
import {
  cancelOrder,
  invitation,
  orderOptions,
  ownOrder,
  placeOrder,
  quoteForCustomer,
  switchToSolo,
} from './orders.service.js';
import { orderDetail, orderRow } from './orders.view.js';

const HEARTBEAT_MS = 25_000;
/** Shorter than an access token's life, so a client always reconnects with a valid one. */
const STREAM_MS = 10 * 60_000;

export const orderRoutes = createRoutes('/orders', { tag: 'Orders', roles: ['customer'] });
const detail = async (user, id) => orderDetail(await ownOrder(user, id));

orderRoutes.get(
  '/options',
  { query: optionsQuerySchema, summary: 'Windows and owner for the order form' },
  ({ user, query }) => orderOptions(user, query),
);

orderRoutes.post(
  '/quote',
  { body: quoteSchema, summary: 'Price preview' },
  async ({ user, body }) => {
    const quote = await quoteForCustomer(user, body);
    track('order_quoted', { gallons: body.gallons, mode: body.mode });
    return quote;
  },
);

orderRoutes.post(
  '',
  { body: orderSchema, status: 201, summary: 'Place an order. Accepts an Idempotency-Key header' },
  ({ user, body, req }) =>
    once(req, async () =>
      detail(user, (await placeOrder({ user, input: body, source: 'web' }))._id),
    ),
);

orderRoutes.get(
  '',
  { query: ordersQuerySchema, summary: 'My orders, newest first' },
  async ({ user, query }) => {
    const { page, limit, status } = query;
    const profile = await profileOf(user);
    const filter = {
      customerId: profile._id,
      ...(status && { status: status === 'active' ? { $in: ACTIVE_ORDER_STATUSES } : status }),
    };
    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('ownerId')
        .lean(),
      Order.countDocuments(filter),
    ]);
    return new Page(
      orders.map((o) => orderRow(o, o.ownerId.businessName)),
      { page, limit, total },
    );
  },
);

orderRoutes.get(
  '/:id',
  { params: idParams, summary: 'Order with pool, price and tracking' },
  ({ user, params }) => detail(user, params.id),
);
orderRoutes.post(
  '/:id/cancel',
  { params: idParams, summary: 'Cancel before the tanker leaves' },
  async ({ user, params }) => {
    await cancelOrder(user, params.id);
    return detail(user, params.id);
  },
);
orderRoutes.post(
  '/:id/switch-to-solo',
  { params: idParams, summary: 'Leave the shared trip and pay the full delivery charge' },
  async ({ user, params }) => {
    await switchToSolo(user, params.id);
    return detail(user, params.id);
  },
);
orderRoutes.post(
  '/:id/confirm',
  {
    params: idParams,
    body: confirmSchema,
    summary: 'Say how much water arrived, and rate the owner',
  },
  ({ user, params, body }) => confirmDelivery(user, params.id, body),
);

orderRoutes.get(
  '/:id/events',
  {
    params: idParams,
    summary: 'Server-Sent Events: `changed` whenever the order or its pool changes',
  },
  async ({ user, params, res }) => {
    await ownOrder(user, params.id);
    // An open stream would keep a serverless function busy, so the website polls instead.
    if (isServerless) return res.status(204).end();
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('event: ready\ndata: {}\n\n');
    const stop = subscribe(orderChannel(params.id), (type) =>
      res.write(`event: ${type}\ndata: {}\n\n`),
    );
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
    const end = setTimeout(() => res.end(), STREAM_MS);
    res.on('close', () => {
      stop();
      clearInterval(heartbeat);
      clearTimeout(end);
    });
  },
);

export const poolRoutes = createRoutes('/pools', { tag: 'Orders', roles: ['customer'] });
poolRoutes.post(
  '/:id/invite',
  { params: idParams, summary: 'Link and text to invite a neighbour' },
  ({ user, params }) => invitation(user, params.id),
);
