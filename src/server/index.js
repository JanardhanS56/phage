import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, safeConfigSummary } from '../config.js';
import { closePool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import { markStaleRunsInterrupted } from '../db/repo.js';
import { logger, setRedactor } from '../logger.js';
import {
  createPasscodeMiddleware,
  registerAuthRoutes,
} from '../security/passcode.js';
import { registerRoutes } from './routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../../web');

setRedactor(redact);

/**
 * Create the Express application.
 * @param {{ webDir?: string, routeDeps?: Parameters<typeof registerRoutes>[1] }} [options]
 */
export function createApp({ webDir = WEB_DIR, routeDeps } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(
    helmet({
      frameguard: false,
      contentSecurityPolicy: {
        directives: {
          ...helmet.contentSecurityPolicy.getDefaultDirectives(),
          'frame-ancestors': ["'self'", 'https://infriqa.ai', 'https://*.infriqa.ai'],
          'script-src': ["'self'", 'https://static.cloudflareinsights.com'],
          'connect-src': ["'self'", 'https://cloudflareinsights.com'],
          'upgrade-insecure-requests': null,
        },
      },
    }),
  );
  app.use(express.json({ limit: '2mb' }));

  const healthHandler = (_req, res) => {
    res.status(200).json({
      ok: true,
      service: 'phage',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  };
  app.get('/healthz', healthHandler);
  app.get('/api/health', healthHandler);

  const getCfg = () => routeDeps?.config || getConfig();
  registerAuthRoutes(app, { getCfg });
  app.use(createPasscodeMiddleware({ getCfg }));

  registerRoutes(app, routeDeps);
  app.use(express.static(webDir));

  app.use((err, _req, res, _next) => {
    if (err?.name === 'MulterError') {
      return res.status(400).json({ error: err.message });
    }
    logger.error('Unhandled request error', { error: err });
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

export async function recoverStaleRuns(db) {
  try {
    const rows = await markStaleRunsInterrupted(db);
    if (rows.length > 0) {
      logger.warn('Marked stale runs as failed after restart', {
        count: rows.length,
        runIds: rows.map((r) => r.id),
      });
    }
    return rows;
  } catch (err) {
    logger.warn('Stale run recovery skipped', { error: err });
    return [];
  }
}

/**
 * Start the HTTP server and wire graceful shutdown handlers.
 * @param {ReturnType<typeof getConfig>} [config]
 */
export function startServer(config = getConfig()) {
  if (config.databaseUrl) {
    void recoverStaleRuns();
  }
  const app = createApp();
  const host = process.env.HOST || '0.0.0.0';
  const server = app.listen(config.port, host, () => {
    logger.info('Phage server listening', { ...safeConfigSummary(config), host });
  });

  let closing = false;
  function shutdown(signal) {
    if (closing) return;
    closing = true;
    logger.info('Shutting down Phage server', { signal });

    const forceTimer = setTimeout(() => {
      logger.warn('Forced shutdown after timeout');
      process.exit(1);
    }, 5000);
    forceTimer.unref();

    server.close(async (err) => {
      clearTimeout(forceTimer);
      await closePool().catch(() => {});
      if (err) {
        logger.error('Error during server close', { error: err });
        process.exit(1);
      }
      logger.info('Phage server closed cleanly');
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { app, server, shutdown };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  startServer();
}
