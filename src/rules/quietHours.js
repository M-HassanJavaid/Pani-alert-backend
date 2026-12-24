import { DAY_MS, MINUTE_MS, localMinutes, startOfLocalDay } from '../shared/index.js';

/** @typedef {{ start: number, end: number }} Quiet minutes after local midnight, e.g. 1290 and 480 */

/** @param {Date} date @param {Quiet} quiet */
export function isQuiet(date, { start, end }) {
  const m = localMinutes(date);
  return start > end ? m >= start || m < end : m >= start && m < end;
}

/** `date` itself, or the end of the quiet period it falls in. */
export function nextAllowed(date, quiet) {
  if (!isQuiet(date, quiet)) return date;
  const end = new Date(startOfLocalDay(date).getTime() + quiet.end * MINUTE_MS);
  return end > date ? end : new Date(end.getTime() + DAY_MS);
}
