import { env } from '../config/env.js';
import { ConfigEntry } from '../models/system.js';

const defaults = {
  officialRate1000: env.OFFICIAL_RATE_1000,
  poolRadiusM: env.POOL_RADIUS_M,
  ownerTimeoutMinutes: env.OWNER_TIMEOUT_MIN,
  poolCutoffMinutes: 120,
  /** Minutes after local midnight: 21:30 to 08:00. */
  quietHours: { start: 21 * 60 + 30, end: 8 * 60 },
  neighbourAlertsPerDay: 3,
  /** All consented messages (alerts, reminders, slot offers) to one person in a day. */
  optionalEmailsPerDay: 6,
  slotOffersPerDay: 1,
  /** How long an offer in an email can be accepted. */
  promptHours: 24,
  minutesPerStop: 15,
  roughGallonsPerDay: 110,
  reliabilityWeights: { onTime: 40, confirmed: 40, rating: 20 },
};

let cached = null;
let readAt = 0;

/** Business settings: defaults overridden by the `config` collection, cached for 60 seconds. */
export async function getSettings() {
  if (!cached || Date.now() - readAt > 60_000) {
    const rows = await ConfigEntry.find().lean();
    const known = rows.filter((r) => Object.hasOwn(defaults, r._id));
    cached = { ...defaults, ...Object.fromEntries(known.map((r) => [r._id, r.value])) };
    readAt = Date.now();
  }
  return cached;
}

export const clearSettingsCache = () => {
  cached = null;
};

/** A window must start late enough for the pool cutoff and then the owner's response time. */
export const windowLeadMs = (s) => (s.poolCutoffMinutes + s.ownerTimeoutMinutes) * 60_000;
