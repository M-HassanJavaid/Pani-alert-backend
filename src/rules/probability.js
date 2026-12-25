import { formatGallons } from '../shared/index.js';
import { calendarDaysBetween } from './refill.js';

/** Population standard deviation divided by the mean, turned into a 0..1 regularity score. */
export function regularity(gallons) {
  const mean = gallons.reduce((a, b) => a + b, 0) / gallons.length;
  if (!mean) return 0;
  const variance = gallons.reduce((sum, g) => sum + (g - mean) ** 2, 0) / gallons.length;
  return Math.max(0, 1 - Math.sqrt(variance) / mean);
}

/**
 * Chance (whole percent) that a home orders in the next 24 hours. A heuristic, not a model
 * (spec 5.5).
 */
export function orderProbability({ daysSinceLast, cycleDays, gallons, orderedToday }) {
  if (orderedToday) return 6;
  const r = daysSinceLast / cycleDays;
  const p = 20 + 62 * Math.min(1, r) + 8 * regularity(gallons) + (r > 1 ? 4 : 0);
  return Math.round(Math.min(96, p));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `Orders every ~9 days, last delivery 8 days ago, usually 1,000 gal (6 orders on record)` */
export function probabilityReason(stats, now, orderedToday) {
  if (orderedToday) return 'Already has an order or a delivery today';
  const ago = calendarDaysBetween(stats.lastDeliveryAt, now);
  const last = ago <= 0 ? 'today' : `${plural(ago, 'day')} ago`;
  return `Orders every ~${plural(Math.round(stats.cycleDays), 'day')}, last delivery ${last}, usually ${formatGallons(stats.usualGallons)} (${plural(stats.deliveries, 'order')} on record)`;
}
