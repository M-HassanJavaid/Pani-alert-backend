export const TIME_ZONE = 'Asia/Karachi';
/** Pakistan has a fixed UTC+5 offset and no daylight saving time. */
export const TZ_OFFSET_MS = 5 * 60 * 60 * 1000;

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const ORDER_GALLONS = [500, 1000, 1500, 2000];
export const POOL_MAX_ORDER_GALLONS = 1500;
export const JOIN_GALLONS = 1000;
export const TANK_GALLONS = [500, 1000, 2000, 3000];
export const TANKER_CAPACITIES = [1000, 2000, 3000, 5000];
export const DEFAULT_MIN_TRIP_GALLONS = 2000;

/** Local start hours of the two-hour delivery windows. */
export const WINDOW_START_HOURS = [8, 10, 12, 14, 16, 18];
export const WINDOW_HOURS = 2;
export const WINDOWS_SHOWN = 3;
/** How far ahead a window may be booked (slot offers can be later than the three shown). */
export const MAX_WINDOW_DAYS_AHEAD = 7;

export const CODE_LENGTH = 4;
export const OTP_LENGTH = 6;
export const MAX_CODE_ATTEMPTS = 5;
export const MAX_OTP_ATTEMPTS = 5;
export const OTP_RESEND_SECONDS = 30;

export const FORECAST_THRESHOLDS = [60, 70, 80];

export const DECLINE_REASONS = [
  'Tanker not available',
  'Too few gallons',
  'Area not reachable',
  'Vehicle problem',
  'Other',
];
export const SKIP_REASONS = ['Customer not home', 'Tank not reachable', 'Order refused', 'Other'];
export const ABORT_REASONS = ['Tanker breakdown', 'No water at source', 'Road closed', 'Other'];

/** The exact wording the customer agrees to. Stored with every consent record. */
export const CONSENT_TEXT =
  'Send me delivery and refill reminders by email. This includes alerts when a neighbour orders a tanker. You can stop them at any time with the link in each email.';
