import { z } from 'zod';
import { CODE_LENGTH, OTP_LENGTH } from '../constants.js';
import { normalisePhone } from '../format.js';

export const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'That id is not valid.');

/** Accepts common local formats and outputs E.164. */
export const phone = z
  .string()
  .refine((v) => normalisePhone(v) !== null, 'Enter a mobile number like 0300-1234567.')
  .overwrite((v) => normalisePhone(v) ?? v);

export const otpCode = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${OTP_LENGTH}}$`), `Enter the ${OTP_LENGTH}-digit code.`);

export const deliveryCode = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${CODE_LENGTH}}$`), `Enter the ${CODE_LENGTH}-digit code.`);

export const point = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const oneOf = (values, message) =>
  z.number({ error: message }).refine((v) => values.includes(v), message);

/** Lower-cased, because people type their address differently each time. */
export const email = z
  .string({ error: 'Enter your email address.' })
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter an email address like name@example.com.').max(254));

/** A required short text field with a friendly message when empty. */
export const text = (label, max = 80) =>
  z
    .string({ error: `Enter ${label}.` })
    .trim()
    .min(1, `Enter ${label}.`)
    .max(max, `Keep this under ${max} characters.`);

export const rupees = (label, min = 1) =>
  z
    .number({ error: `Enter ${label} as a whole number.` })
    .int(`Enter ${label} as a whole number.`)
    .min(min, min > 0 ? `Enter ${label} above 0.` : `Enter ${label}, 0 or more.`)
    .max(1_000_000, 'That amount is too large.');

export const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const idParams = z.object({ id: objectId });
export const homeIdParams = z.object({ homeId: objectId });
export const stopParams = z.object({ id: objectId, stopId: objectId });
export const reasonBody = z.object({ reason: text('a reason', 200) });
