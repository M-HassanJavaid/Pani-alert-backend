import { z } from 'zod';

/** Anything goes here: checking the signature is what tells a damaged link apart. */
const token = z.string().max(2000);
const action = z.enum(['order', 'join']);

export const linkTokenSchema = z.object({ token });
export const orderLinkSchema = z.object({
  token,
  action,
  expectedTotal: z.number().int().nonnegative().optional(),
});
export const linkConsentSchema = z.object({ token, emailReminders: z.boolean() });
export const messageActionSchema = z.object({ action });
