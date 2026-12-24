import { z } from 'zod';
import { DISPUTE_STATUSES, EMAIL_STATUSES } from '../enums.js';
import { pagination, text } from './common.js';

export const adminOrdersQuerySchema = pagination.extend({
  q: z.string().trim().max(80).default(''),
});
export const adminEmailsQuerySchema = pagination.extend({
  q: z.string().trim().max(80).default(''),
  status: z.enum(EMAIL_STATUSES).optional(),
});
export const disputesQuerySchema = pagination.extend({
  status: z.enum(DISPUTE_STATUSES).optional(),
});
export const disputePatchSchema = z
  .object({
    status: z.enum(['resolved', 'rejected']),
    resolution: text('a short note', 500),
    /** Only for a stop locked after wrong codes: what really happened. */
    outcome: z.enum(['delivered', 'not_delivered']).optional(),
  })
  .strict();
export const ownerStatusSchema = z.object({ status: z.enum(['active', 'suspended']) });
export const userStatusSchema = z.object({ status: z.enum(['active', 'blocked']) });

const ring = z
  .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
  .min(4, 'A boundary needs at least three corners.')
  .refine((r) => {
    const last = r[r.length - 1];
    return r[0][0] === last[0] && r[0][1] === last[1];
  }, 'The first and last corner must be the same.');
export const areaSchema = z.object({
  name: text('the area name'),
  city: text('the city').default('Karachi'),
  polygon: z.object({ type: z.literal('Polygon'), coordinates: z.array(ring).min(1) }),
  active: z.boolean().default(true),
});
export const areaPatchSchema = z
  .object({ name: text('the area name').optional(), active: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');
export const templatePatchSchema = z.object({
  subject: text('the subject', 120).regex(/^[^\r\n]*$/, 'Keep the subject on one line.'),
  text: text('the message', 1000),
});
