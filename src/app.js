import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { env } from './config/env.js';
import { isDbReady } from './lib/db.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { apiRoutes } from './modules/index.js';
import { openApiRoute } from './modules/system/openapi.js';

/** No query string, and no unsubscribe token. */
const safePath = (url) => url.split('?')[0].replace(/(\/unsubscribe\/).*/, '$1...');

export function createApp() {
  const app = express();
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(
    pinoHttp({
      logger,
      genReqId: (_req, res) => {
        const id = randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      serializers: {
        // Paths only: a query string can hold a name, email or phone number someone searched for.
        req: (req) => ({ id: req.id, method: req.method, url: safePath(req.url) }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
        useDefaults: false,
      },
    }),
  );
  app.use(cors({ origin: new URL(env.APP_URL).origin, credentials: true }));

  app.get('/health', (_req, res) => {
    const database = isDbReady();
    res
      .status(database ? 200 : 503)
      .json({ data: { status: database ? 'ok' : 'unavailable', database } });
  });

  // Answers are personal, so nothing between the API and the browser may keep them.
  app.use('/api', (_req, res, next) => {
    res.set('cache-control', 'private, no-cache');
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  for (const { base, router } of apiRoutes) app.use(`/api/v1${base}`, router);
  app.use('/api/v1', openApiRoute);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
