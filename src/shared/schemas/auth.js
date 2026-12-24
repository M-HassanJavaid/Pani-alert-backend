import { z } from 'zod';
import { LANGUAGES } from '../enums.js';
import { email, otpCode, phone, text } from './common.js';

export const otpRequestSchema = z.object({
  email,
  purpose: z.enum(['login', 'email_change']).default('login'),
});

export const otpVerifySchema = z.object({
  email,
  code: otpCode,
  emailReminders: z.boolean().default(true),
  inviteToken: z.string().trim().max(64).optional(),
});

export const mePatchSchema = z
  .object({
    name: text('your name', 60).optional(),
    phone: phone.optional(),
    language: z.enum(LANGUAGES).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

export const emailChangeSchema = z.object({ email, code: otpCode });
export const consentPatchSchema = z.object({ emailReminders: z.boolean() });
