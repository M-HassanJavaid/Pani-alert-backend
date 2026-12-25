import { z } from 'zod';
import { DEFAULT_MIN_TRIP_GALLONS, FORECAST_THRESHOLDS, TANKER_CAPACITIES } from '../constants.js';
import { email, objectId, oneOf, pagination, phone, point, rupees, text } from './common.js';

/** Karachi plates such as `JZ-4821`, `TKA-123` or `LES 15 1234`. */
const vehicleNo = z
  .string({ error: 'Enter your vehicle number.' })
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{1,4}[- ]?(\d{2}[- ])?\d{3,4}$/, 'Enter a vehicle number like JZ-4821.');

const tankerFields = {
  businessName: text('your business name'),
  phone,
  capacityGallons: oneOf(TANKER_CAPACITIES, 'Choose your tanker capacity.'),
  vehicleNo,
  waterSource: text('where you fill up'),
  waterSourceLocation: point.nullish(),
  areaIds: z.array(objectId).min(1, 'Choose at least one area.').max(50),
  minTripGallons: z
    .number({ error: 'Enter your smallest trip in gallons.' })
    .int('Enter a whole number of gallons.')
    .min(0, 'Enter 0 or more.')
    .max(5000, 'That is larger than any tanker.')
    .default(DEFAULT_MIN_TRIP_GALLONS),
};

const priceFields = {
  pricePer1000: rupees('your price'),
  deliveryCharge: rupees('your delivery charge', 0),
};

const fitsTanker = [
  (v) => v.minTripGallons <= v.capacityGallons,
  { path: ['minTripGallons'], error: 'Your smallest trip cannot be larger than your tanker.' },
];

export const priceSchema = z.object(priceFields);
export const ownerSetupSchema = z.object({ ...tankerFields, ...priceFields }).refine(...fitsTanker);
export const tankerFormSchema = z.object(tankerFields).refine(...fitsTanker);

export const ownerSettingsPatchSchema = z
  .object({
    ...Object.fromEntries(Object.entries(tankerFields).map(([k, s]) => [k, s.optional()])),
    minTripGallons: z.number().int().min(0).max(5000).optional(),
    status: z.enum(['active', 'paused']).optional(),
    emailNewRequest: z.boolean().optional(),
    forecastEmail: z.boolean().optional(),
    forecastThreshold: oneOf(FORECAST_THRESHOLDS, 'Choose an alert level.').optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

export const acceptPoolSchema = z.object({
  acceptBelowMinimum: z.boolean().default(false),
  acceptSameWindow: z.boolean().default(false),
});
export const dueQuerySchema = z.object({
  day: z.iso.date().optional(),
  area: objectId.optional(),
});
export const remindersSendSchema = z.object({
  homeIds: z.array(objectId).min(1, 'Select at least one home.').max(200),
});
export const autoRemindersSchema = z.object({ enabled: z.boolean() });
export const forecastQuerySchema = z.object({
  threshold: z.coerce.number().int().min(0).max(100).optional(),
});
export const offerSlotSchema = z.object({ windowStart: z.coerce.date() });
export const customersQuerySchema = pagination.extend({
  q: z.string().trim().max(80).default(''),
  sort: z
    .enum(['home', 'area', 'cycleDays', 'usualGallons', 'lastDeliveryAt', 'emailConsent'])
    .default('lastDeliveryAt'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});
export const earningsQuerySchema = z
  .object({ from: z.iso.date().optional(), to: z.iso.date().optional() })
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    path: ['to'],
    error: 'The end date must be after the start date.',
  });
export const ownerInviteSchema = z.object({
  email,
  businessName: text('the business name'),
  /** Says yes to turning a customer who has a saved home into an owner. */
  convertCustomer: z.boolean().default(false),
});
