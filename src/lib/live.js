import { EventEmitter } from 'node:events';
import { LiveEvent } from '../models/system.js';
import { logger } from './logger.js';

const bus = new EventEmitter().setMaxListeners(0);
let stream = null;
let stopped = true;

/** Tells every API process that something changed. The worker uses this too. */
export const publish = (channel, type) => LiveEvent.create({ channel, type });

export function subscribe(channel, listener) {
  bus.on(channel, listener);
  return () => bus.off(channel, listener);
}

/** Follows the live_events collection with a change stream (needs a replica set). */
export function startLive() {
  stopped = false;
  stream = LiveEvent.watch([{ $match: { operationType: 'insert' } }]);
  stream.on('change', ({ fullDocument: e }) => bus.emit(e.channel, e.type));
  stream.on('error', (err) => {
    if (stopped) return;
    // Clients also poll, so a short gap only delays an update.
    logger.warn({ err }, 'live updates interrupted, reconnecting');
    stream.close().catch(() => {});
    setTimeout(() => !stopped && startLive(), 2000).unref();
  });
}

export async function stopLive() {
  stopped = true;
  await stream?.close().catch(() => {});
}
