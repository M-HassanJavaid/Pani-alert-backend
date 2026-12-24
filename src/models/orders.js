import {
  ACTIVE_ORDER_STATUSES,
  DISPUTE_REASONS,
  DISPUTE_STATUSES,
  ORDER_MODES,
  ORDER_SOURCES,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  POOL_STATUSES,
  RECEIVED,
  STOP_STATUSES,
  TRIP_STATUSES,
} from '../shared/index.js';
import { define, integer, need, oneOf, pointField, ref } from './define.js';

export const Pool = define(
  'Pool',
  'pools',
  {
    ownerId: need(ref('Owner')),
    areaId: need(ref('Area')),
    anchorLocation: need(pointField),
    windowStart: need(Date),
    windowEnd: need(Date),
    capacityGallons: need(integer),
    filledGallons: need(integer),
    private: { type: Boolean, required: true },
    status: oneOf(POOL_STATUSES, 'open'),
    cutoffAt: need(Date),
    /** When the pool stopped taking orders; the owner's response time counts from here. */
    lockedAt: Date,
    /** Prices are fixed when the pool opens, so later price changes never touch it. */
    pricePer1000: need(integer),
    deliveryCharge: need(integer),
    officialRate1000: need(integer),
    tripId: ref('Trip'),
  },
  [
    [{ anchorLocation: '2dsphere' }],
    [{ ownerId: 1, status: 1, windowStart: 1 }],
    [{ status: 1, cutoffAt: 1 }],
  ],
);

export const Order = define(
  'Order',
  'orders',
  {
    number: need(String),
    customerId: need(ref('CustomerProfile')),
    homeId: need(ref('Home')),
    ownerId: need(ref('Owner')),
    poolId: need(ref('Pool')),
    gallons: need(integer),
    windowStart: need(Date),
    windowEnd: need(Date),
    mode: oneOf(ORDER_MODES),
    source: oneOf(ORDER_SOURCES),
    status: oneOf(ORDER_STATUSES, 'requested'),
    quote: {
      pricePer1000: need(integer),
      deliveryCharge: need(integer),
      poolGallonsAtQuote: need(integer),
      subtotal: need(integer),
      deliveryShare: need(integer),
      total: need(integer),
      officialRef: need(integer),
      savedVsSolo: need(integer),
    },
    /** Today's share and total. Start equal to the quote and can only go down. */
    deliveryShare: need(integer),
    total: need(integer),
    finalAmount: integer,
    deliveredGallons: integer,
    deliveredAt: Date,
    codeHash: need(String),
    codeAttempts: { ...integer, required: true, default: 0 },
    declineReason: String,
    cancelReason: String,
    alertsHandledAt: Date,
    confirmReminderAt: Date,
    timeline: [{ _id: false, status: String, at: Date, by: String }],
  },
  [
    [{ number: 1 }, { unique: true }],
    [{ customerId: 1, createdAt: -1 }],
    [{ ownerId: 1, status: 1, windowStart: 1 }],
    [{ poolId: 1 }],
    [{ homeId: 1, createdAt: -1 }],
    [
      { homeId: 1 },
      {
        name: 'one_active_order_per_home',
        unique: true,
        partialFilterExpression: { status: { $in: ACTIVE_ORDER_STATUSES } },
      },
    ],
  ],
);

export const Trip = define(
  'Trip',
  'trips',
  {
    ownerId: need(ref('Owner')),
    tankerId: need(ref('Tanker')),
    poolId: need(ref('Pool')),
    driverUserId: ref('User'),
    status: oneOf(TRIP_STATUSES, 'scheduled'),
    windowStart: need(Date),
    windowEnd: need(Date),
    totalGallons: need(integer),
    earnings: { ...integer, required: true, default: 0 },
    startedAt: Date,
    completedAt: Date,
    abortReason: String,
    flags: [
      {
        _id: false,
        orderId: ref('Order'),
        type: { type: String, enum: ['short', 'none'] },
        at: Date,
      },
    ],
  },
  [
    [{ ownerId: 1, status: 1, createdAt: -1 }],
    [
      { ownerId: 1 },
      {
        name: 'one_trip_in_progress',
        unique: true,
        partialFilterExpression: { status: 'in_progress' },
      },
    ],
  ],
);

export const TripStop = define(
  'TripStop',
  'trip_stops',
  {
    tripId: need(ref('Trip')),
    orderId: need(ref('Order')),
    sequence: need(integer),
    status: oneOf(STOP_STATUSES, 'pending'),
    arrivedAt: Date,
    fillingAt: Date,
    deliveredAt: Date,
    gallons: need(integer),
    cashDue: need(integer),
    distanceM: { ...integer, default: 0 },
    skipReason: String,
  },
  [[{ tripId: 1, sequence: 1 }], [{ orderId: 1 }, { unique: true }]],
);

export const DeliveryConfirmation = define(
  'DeliveryConfirmation',
  'delivery_confirmations',
  {
    orderId: need(ref('Order')),
    received: oneOf(RECEIVED),
    receivedGallons: integer,
    note: String,
    confirmedAt: need(Date),
    source: oneOf(['web', 'auto']),
  },
  [[{ orderId: 1 }, { unique: true }]],
);

export const Payment = define(
  'Payment',
  'payments',
  {
    orderId: need(ref('Order')),
    method: oneOf(['cash'], 'cash'),
    amount: need(integer),
    status: oneOf(PAYMENT_STATUSES),
    collectedAt: Date,
    adjustmentReason: String,
  },
  [[{ orderId: 1 }]],
);

export const Rating = define(
  'Rating',
  'ratings',
  {
    orderId: need(ref('Order')),
    ownerId: need(ref('Owner')),
    customerId: need(ref('CustomerProfile')),
    stars: { type: Number, required: true, min: 1, max: 5 },
    comment: String,
  },
  [[{ orderId: 1 }, { unique: true }], [{ ownerId: 1, createdAt: -1 }]],
);

export const Dispute = define(
  'Dispute',
  'disputes',
  {
    orderId: need(ref('Order')),
    tripId: need(ref('Trip')),
    ownerId: need(ref('Owner')),
    raisedBy: oneOf(['customer', 'owner']),
    reason: oneOf(DISPUTE_REASONS),
    claimedGallons: integer,
    note: String,
    status: oneOf(DISPUTE_STATUSES, 'open'),
    resolution: String,
    resolvedBy: ref('User'),
    resolvedAt: Date,
  },
  [[{ status: 1, createdAt: -1 }], [{ ownerId: 1, status: 1 }], [{ orderId: 1 }]],
);

export const HomeStats = define(
  'HomeStats',
  'home_stats',
  {
    ownerId: need(ref('Owner')),
    homeId: need(ref('Home')),
    deliveries: need(integer),
    lastDeliveryAt: need(Date),
    cycleDays: need(Number),
    usualGallons: need(integer),
    gallonsPerDay: need(integer),
    history: [{ _id: false, at: Date, gallons: Number }],
    rough: { type: Boolean, required: true },
    lastReminderAt: Date,
    lastReminderCycleKey: String,
  },
  [[{ ownerId: 1, homeId: 1 }, { unique: true }], [{ ownerId: 1, lastDeliveryAt: 1 }]],
);

export const Forecast = define(
  'Forecast',
  'forecasts',
  {
    ownerId: need(ref('Owner')),
    runAt: need(Date),
    items: [
      { _id: false, homeId: ref('Home'), probability: Number, reasonText: String, rough: Boolean },
    ],
    emailSent: { type: Boolean, required: true, default: false },
  },
  [[{ ownerId: 1, runAt: -1 }], [{ runAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 }]],
);

export const ForecastOutcome = define(
  'ForecastOutcome',
  'forecast_outcomes',
  {
    forecastId: need(ref('Forecast')),
    homeId: need(ref('Home')),
    predicted: need(Number),
    orderedWithin24h: { type: Boolean, required: true },
  },
  [[{ forecastId: 1, homeId: 1 }, { unique: true }]],
);
