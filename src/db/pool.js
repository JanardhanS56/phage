import pg from 'pg';
import { buildDatabaseUrlFromPgEnv, getConfig } from '../config.js';
import { logger } from '../logger.js';
import { redact } from './redact.js';

const { Pool } = pg;

let activePool = null;

function isProductionEnv(env = process.env) {
  return String(env?.NODE_ENV || '').trim().toLowerCase() === 'production';
}

function isTestEnv(env = process.env) {
  return (
    String(env?.NODE_ENV || '').trim().toLowerCase() === 'test' ||
    Boolean(env?.VITEST)
  );
}

function resolveDatabaseUrl(cfg, env = process.env) {
  const resolvedCfg = cfg || getConfig();
  const primaryUrl = String(
    resolvedCfg.databaseUrl || buildDatabaseUrlFromPgEnv(env) || '',
  ).trim();
  const testUrl = isProductionEnv(env)
    ? ''
    : String(env?.TEST_DATABASE_URL || '').trim();

  return isTestEnv(env) ? testUrl || primaryUrl : primaryUrl || testUrl;
}

/**
 * Return true when a Postgres connection URL is configured for the current env.
 * @param {{ databaseUrl?: string }} [cfg]
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function hasDatabaseConfig(cfg, env = process.env) {
  return Boolean(resolveDatabaseUrl(cfg, env));
}

/**
 * Resolve the Postgres connection string or throw a clear actionable error.
 * @param {string} [explicitUrl]
 * @param {{ databaseUrl?: string }} [cfg]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function getDatabaseUrl(explicitUrl, cfg, env = process.env) {
  if (explicitUrl && String(explicitUrl).trim()) {
    return String(explicitUrl).trim();
  }
  const url = resolveDatabaseUrl(cfg, env);
  if (!url) {
    throw new Error(
      'DATABASE_URL is missing. Set DATABASE_URL (or PGHOST/PGUSER/PGDATABASE) in .env or environment variables before connecting to Postgres.',
    );
  }
  return url;
}

/**
 * Build pg Pool configuration with Neon-compatible SSL handling.
 * @param {string} connectionString
 */
export function buildPoolConfig(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL is not a valid Postgres connection URL.');
  }

  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  const isNeon = parsed.hostname.endsWith('.neon.tech');

  let ssl = false;
  if (sslMode === 'disable') {
    ssl = false;
  } else if (
    isNeon ||
    sslMode === 'require' ||
    sslMode === 'verify-ca' ||
    sslMode === 'verify-full' ||
    !isLocal
  ) {
    ssl = { rejectUnauthorized: isNeon || sslMode === 'verify-full' };
    // Avoid pg-connection-string v3 deprecation warning when we manage SSL explicitly.
    parsed.searchParams.delete('sslmode');
  }

  return {
    connectionString: parsed.toString(),
    ssl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
}

/**
 * Create a new pg Pool instance.
 * @param {{ databaseUrl?: string, PoolClass?: typeof Pool }} [options]
 */
export function createPool({ databaseUrl, PoolClass = Pool } = {}) {
  const connectionString = getDatabaseUrl(databaseUrl);
  const poolConfig = buildPoolConfig(connectionString);
  const pool = new PoolClass(poolConfig);

  if (typeof pool.on === 'function') {
    pool.on('error', (err) => {
      logger.error('Unexpected Postgres pool error', { error: redact(err) });
    });
  }

  return pool;
}

/**
 * Return the singleton pg Pool, creating it on first use.
 */
export function getPool() {
  if (!activePool) {
    activePool = createPool();
  }
  return activePool;
}

/**
 * Override the singleton pool (for unit tests).
 * @param {unknown} pool
 */
export function setPool(pool) {
  activePool = pool;
}

/**
 * Close and reset the singleton pg Pool.
 */
export async function closePool() {
  if (!activePool) return;
  const pool = activePool;
  activePool = null;
  if (typeof pool.end === 'function') {
    await pool.end();
  }
}

/**
 * Run a parameterized SQL query against the pool.
 * @param {string} text
 * @param {unknown[]} [params]
 * @param {import('pg').Pool} [pool]
 */
export function query(text, params = [], pool = getPool()) {
  return pool.query(text, params);
}

/**
 * Execute a callback inside a database transaction.
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {import('pg').Pool} [pool]
 * @returns {Promise<T>}
 */
export async function withTransaction(fn, pool = getPool()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already dropped
    }
    throw err;
  } finally {
    client.release();
  }
}
