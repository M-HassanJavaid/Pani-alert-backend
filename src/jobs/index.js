import { autoClose, remindToConfirm } from '../modules/confirmations/confirmations.service.js';
import {
  autoReminders,
  labelOutcomes,
  nightlyForecasts,
} from '../modules/forecast/forecast.service.js';
import { sweepNeighbourAlerts } from '../modules/orders/alerts.js';
import { rebuildAllStats } from '../modules/stats/stats.service.js';
import { applyRetention } from '../modules/system/retention.js';
import { expireUnanswered, lockPoolsAtCutoff } from '../modules/trips/trips.service.js';

/**
 * Scheduled work (spec 11.6). `dailyAt` is Karachi time. Every job can safely run twice.
 * @type {{ name: string, everyMinutes?: number, dailyAt?: string, run: (time: Date) => Promise<unknown> }[]}
 */
export const jobs = [
  { name: 'poolCutoff', everyMinutes: 1, run: lockPoolsAtCutoff },
  { name: 'ownerTimeout', everyMinutes: 1, run: expireUnanswered },
  { name: 'neighbourAlerts', everyMinutes: 1, run: sweepNeighbourAlerts },
  { name: 'confirmReminders', everyMinutes: 15, run: remindToConfirm },
  { name: 'autoCloseDeliveries', everyMinutes: 15, run: autoClose },
  { name: 'statsRebuild', dailyAt: '03:00', run: rebuildAllStats },
  { name: 'retention', dailyAt: '03:30', run: applyRetention },
  { name: 'forecastOutcomes', dailyAt: '18:00', run: labelOutcomes },
  { name: 'forecastNightly', dailyAt: '18:30', run: nightlyForecasts },
  { name: 'autoReminders', dailyAt: '19:00', run: autoReminders },
];
