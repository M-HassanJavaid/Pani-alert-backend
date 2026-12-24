import pino from 'pino';
import { env, isProduction, isTest } from '../config/env.js';

export const logger = pino({
  level: isTest ? (process.env.TEST_LOG_LEVEL ?? 'silent') : env.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
  ...(isProduction || isTest
    ? {}
    : {
        transport: { target: 'pino-pretty', options: { ignore: 'pid,hostname', singleLine: true } },
      }),
});

/** Privacy-safe product events (spec 14): ids and numbers only, never message text, emails or phones. */
export const track = (event, props = {}) => logger.info({ event, ...props }, 'analytics');
