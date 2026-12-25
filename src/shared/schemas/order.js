import { z } from 'zod';
import { ORDER_GALLONS, POOL_MAX_ORDER_GALLONS } from '../constants.js';
import { ORDER_MODES, ORDER_STATUSES, RECEIVED } from '../enums.js';
import { deliveryCode, objectId, oneOf, pagination } from './common.js';

const orderFields = z.object({
  homeId: objectId,
  gallons: oneOf(ORDER_GALLONS, 'Choose how many gallons you need.'),
  windowStart: z.coerce.date({ error: 'Choose a delivery window.' }),
  mode: z.enum(ORDER_MODES, 'Choose how it should arrive.'),
  /** Join this exact pool, from a neighbour alert or an invite link. */
  poolId: objectId.optional(),
});

export const quoteSchema = orderFields;
export const orderSchema = orderFields.extend({
  /** The total the customer saw; a higher price is refused so they can confirm it. */
  expectedTotal: z.number().int().nonnegative().optional(),
});
export const canPool = (gallons) => gallons <= POOL_MAX_ORDER_GALLONS;

export const ordersQuerySchema = pagination.extend({
  status: z.enum(['active', ...ORDER_STATUSES]).optional(),
});
export const optionsQuerySchema = z.object({
  homeId: objectId,
  /** A damaged invite link should still show the order form. */
  poolId: objectId.optional().or(z.string().transform(() => undefined)),
});
export const completeStopSchema = z.object({ code: deliveryCode });

export const confirmSchema = z
  .object({
    received: z.enum(RECEIVED, 'Choose what you received.'),
    receivedGallons: z.number({ error: 'Enter the gallons you received.' }).int().optional(),
    stars: z.number().int().min(1).max(5).optional(),
    note: z.string().trim().max(500, 'Keep this under 500 characters.').optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (path, message) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.received === 'all' && !v.stars) issue('stars', 'Choose a rating from 1 to 5 stars.');
    if (v.received === 'less' && !(v.receivedGallons > 0))
      issue('receivedGallons', 'Enter the gallons you received.');
    if (v.received === 'none' && !v.note) issue('note', 'Tell us briefly what happened.');
  });
