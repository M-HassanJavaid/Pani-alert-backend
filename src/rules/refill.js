import { DAY_MS, startOfLocalDay } from '../shared/index.js';

const HISTORY = 6;

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round1 = (n) => Math.round(n * 10) / 10;
export const daysBetween = (a, b) => (b.getTime() - a.getTime()) / DAY_MS;
/** Whole days as people count them: yesterday evening is one day ago, even this morning. */
export const calendarDaysBetween = (a, b) => daysBetween(startOfLocalDay(a), startOfLocalDay(b));

/**
 * Refill statistics from delivered orders (spec 5.4).
 * @param {{ at: Date, gallons: number }[]} deliveries any order
 * @param {number} roughGallonsPerDay used only when there is a single delivery
 */
export function summariseDeliveries(deliveries, roughGallonsPerDay) {
  if (deliveries.length === 0) return null;
  const sorted = [...deliveries].sort((a, b) => a.at - b.at);
  const recent = sorted.slice(-HISTORY);
  const spaced = sorted.slice(-(HISTORY + 1));
  const intervals = spaced.slice(1).map((d, i) => daysBetween(spaced[i].at, d.at));
  const usualGallons = Math.round(median(recent.map((d) => d.gallons)));
  // Two deliveries on one day must not produce a zero-day cycle.
  const cycleDays = Math.max(1, round1(median(intervals) ?? usualGallons / roughGallonsPerDay));
  const last = sorted.at(-1);
  return {
    deliveries: sorted.length,
    lastDeliveryAt: last.at,
    cycleDays,
    usualGallons,
    gallonsPerDay: Math.round(usualGallons / cycleDays),
    history: recent,
    rough: sorted.length < 3,
  };
}

export const nextRefillAt = (stats) =>
  new Date(stats.lastDeliveryAt.getTime() + stats.cycleDays * DAY_MS);

/** Estimated fraction of the tank left, 0 to 1. */
export const tankLevel = (stats, now) =>
  Math.min(1, Math.max(0, 1 - daysBetween(stats.lastDeliveryAt, now) / stats.cycleDays));
