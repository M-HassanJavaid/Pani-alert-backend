import {
  HOUR_MS,
  DAY_MS,
  MAX_WINDOW_DAYS_AHEAD,
  TZ_OFFSET_MS,
  WINDOW_HOURS,
  WINDOW_START_HOURS,
  WINDOWS_SHOWN,
} from './constants.js';

/** Midnight in Karachi of the day containing `date`, as a UTC Date. */
export function startOfLocalDay(date) {
  const local = date.getTime() + TZ_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - TZ_OFFSET_MS);
}

/** `YYYY-MM-DD` in Karachi. */
export function localDayKey(date) {
  return new Date(date.getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** Minutes since local midnight. */
export function localMinutes(date) {
  return Math.floor((date.getTime() - startOfLocalDay(date).getTime()) / 60000);
}

/** The instant that is `hour` o'clock local time on the day containing `date`. */
export function atLocalHour(date, hour) {
  return new Date(startOfLocalDay(date).getTime() + hour * HOUR_MS);
}

const windowAt = (start) => ({
  start,
  end: new Date(start.getTime() + WINDOW_HOURS * HOUR_MS),
});

/**
 * Next bookable two-hour windows.
 * @param {Date} now
 * @param {number} leadMs minimum time between now and the window start
 */
export function upcomingWindows(now, leadMs, count = WINDOWS_SHOWN) {
  const out = [];
  for (let day = 0; out.length < count; day += 1) {
    const base = new Date(now.getTime() + day * DAY_MS);
    for (const hour of WINDOW_START_HOURS) {
      const start = atLocalHour(base, hour);
      if (start.getTime() - now.getTime() >= leadMs && out.length < count) {
        out.push(windowAt(start));
      }
    }
  }
  return out;
}

/** The window starting at `start`, or null when that is not a real, bookable slot. */
export function bookableWindow(start, now, leadMs) {
  const minutes = localMinutes(start);
  const aligned = minutes % 60 === 0 && start.getTime() % HOUR_MS === 0;
  if (!aligned || !WINDOW_START_HOURS.includes(minutes / 60)) return null;
  const ahead = start.getTime() - now.getTime();
  if (ahead < leadMs || ahead > MAX_WINDOW_DAYS_AHEAD * DAY_MS) return null;
  return windowAt(start);
}
