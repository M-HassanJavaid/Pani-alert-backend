import { FORECAST_THRESHOLDS, OWNER_STATUSES } from '../shared/index.js';
import { define, integer, need, oneOf, pointField, ref } from './define.js';

export const Owner = define(
  'Owner',
  'owners',
  {
    userId: need(ref('User')),
    businessName: need(String),
    status: oneOf(OWNER_STATUSES, 'invited'),
    areaIds: [ref('Area')],
    capacityGallons: integer,
    minTripGallons: integer,
    reliabilityScore: { type: Number, required: true, default: 100, min: 0, max: 100 },
    ratingAvg: { type: Number, required: true, default: 0 },
    ratingCount: { type: Number, required: true, default: 0 },
    forecast: {
      emailEnabled: { type: Boolean, default: true },
      threshold: { type: Number, enum: FORECAST_THRESHOLDS, default: 70 },
      sendHour: { type: Number, default: 19 },
    },
    autoReminders: { type: Boolean, required: true, default: true },
    notify: { emailNewRequest: { type: Boolean, default: true } },
    /** For the sign-up link the owner sends to existing customers. */
    inviteToken: need(String),
    verifiedAt: Date,
  },
  [
    [{ userId: 1 }, { unique: true }],
    [{ inviteToken: 1 }, { unique: true }],
    [{ status: 1, areaIds: 1 }],
  ],
);

export const Tanker = define(
  'Tanker',
  'tankers',
  {
    ownerId: need(ref('Owner')),
    vehicleNo: need(String),
    capacityGallons: need(integer),
    waterSource: String,
    waterSourceLocation: pointField,
    active: { type: Boolean, required: true, default: true },
  },
  [[{ ownerId: 1 }], [{ vehicleNo: 1 }, { unique: true }]],
);

export const PriceList = define(
  'PriceList',
  'price_lists',
  {
    ownerId: need(ref('Owner')),
    pricePer1000: need(integer),
    deliveryCharge: need(integer),
    effectiveFrom: need(Date),
    officialRef1000: need(integer),
  },
  [[{ ownerId: 1, effectiveFrom: -1 }]],
);
