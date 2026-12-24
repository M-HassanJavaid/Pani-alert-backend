export const ROLES = ['customer', 'owner', 'driver', 'admin'];
export const USER_STATUSES = ['active', 'blocked', 'deleted'];
export const LANGUAGES = ['en', 'ur'];
export const HOME_TYPES = ['house', 'apartment'];
export const OWNER_STATUSES = ['invited', 'active', 'paused', 'suspended'];
export const ORDER_MODES = ['solo', 'pool'];
export const ORDER_SOURCES = ['web', 'email', 'owner_created'];
export const ORDER_STATUSES = [
  'requested',
  'accepted',
  'en_route',
  'delivered',
  'confirmed',
  'auto_closed',
  'declined',
  'cancelled',
  'expired',
];
/** A home may have at most one order in any of these states (spec 10.2). */
export const ACTIVE_ORDER_STATUSES = ['requested', 'accepted', 'en_route', 'delivered'];
/** Orders whose water arrived; the only ones that feed statistics. */
export const FULFILLED_ORDER_STATUSES = ['delivered', 'confirmed', 'auto_closed'];
export const POOL_STATUSES = ['open', 'locked', 'accepted', 'declined', 'expired', 'cancelled'];
export const TRIP_STATUSES = ['scheduled', 'in_progress', 'completed', 'aborted'];
export const STOP_STATUSES = [
  'pending',
  'arrived',
  'filling',
  'delivered',
  'skipped',
  'failed_code',
];
export const RECEIVED = ['all', 'less', 'none'];
export const CONSENT_SCOPES = ['reminders', 'neighbour_alerts'];
export const CONSENT_SOURCES = ['signup', 'profile', 'email_stop', 'email_start', 'admin'];
export const EMAIL_PURPOSES = [
  'otp',
  'order_update',
  'neighbour_alert',
  'reminder',
  'owner_alert',
  'owner_forecast',
  'system',
];
export const EMAIL_STATUSES = ['queued', 'sent', 'failed'];
export const PROMPT_KINDS = ['reminder', 'join', 'slot'];
export const PAYMENT_STATUSES = ['due', 'collected', 'adjusted', 'waived'];
export const DISPUTE_REASONS = ['short', 'none', 'other'];
export const DISPUTE_STATUSES = ['open', 'resolved', 'rejected'];

/** Plain-language labels; status is never shown by colour alone (spec 4.3). */
export const ORDER_STATUS_LABELS = {
  requested: 'Request sent',
  accepted: 'Accepted',
  en_route: 'On the way',
  delivered: 'Delivered',
  confirmed: 'Confirmed',
  auto_closed: 'Delivered, unconfirmed',
  declined: 'Declined',
  cancelled: 'Cancelled',
  expired: 'No response',
};
