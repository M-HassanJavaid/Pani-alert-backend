import { z } from 'zod';
import { TANK_GALLONS } from '../constants.js';
import { HOME_TYPES } from '../enums.js';
import { objectId, oneOf, phone, point, text } from './common.js';

export const homeSchema = z.object({
  areaId: objectId.or(z.literal('')).refine((v) => v !== '', 'Choose your area.'),
  lane: text('your lane or street'),
  houseNo: text('your house or flat number', 30),
  landmark: z.string().trim().max(120, 'Keep this under 120 characters.').optional(),
  type: z.enum(HOME_TYPES),
  tankGallons: oneOf(TANK_GALLONS, 'Choose your tank size.'),
  location: point,
  /** For the driver. Needed once; later it is changed on the profile. */
  phone: phone.optional(),
  /** Asked once, together with the phone number. */
  name: text('your name', 60).optional(),
});

export const homePatchSchema = homeSchema
  .partial()
  .extend({ moved: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

export const waitlistSchema = z.object({ location: point, areaName: text('your area') });
