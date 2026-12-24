import { z } from 'zod';

const token = z.string().min(20, 'This link is not valid.').max(200);
const action = z.enum(['order', 'join']);

export const linkTokenSchema = z.object({ token });
export const orderLinkSchema = z.object({
  token,
  action,
  expectedTotal: z.number().int().nonnegative().optional(),
});
export const linkConsentSchema = z.object({ token, emailReminders: z.boolean() });
export const messageActionSchema = z.object({ action });
