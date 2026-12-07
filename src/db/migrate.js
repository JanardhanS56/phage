import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../logger.js';
import { closePool, getPool, withTransaction } from './pool.js';
import { redact } from './redact.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../db/migrations');

/**
 * Apply pending SQL migrations in lexicographical order, tracking them in
 * `schema_migrations`.
 * @param {{ pool?: import('pg').Pool, migrationsDir?: string }} [options]
 * @returns {Promise<{ applied: string[], skipped: string[] }>}
 */
export async function migrate({
  pool = getPool(),
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
} = {}) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const existing = await pool.query('SELECT filename FROM schema_migrations');
  const appliedSet = new Set(existing.rows.map((row) => row.filename));

  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const applied = [];
  const skipped = [];

  for (const filename of files) {
    if (appliedSet.has(filename)) {
      skipped.push(filename);
      continue;
    }

    const fullPath = path.join(migrationsDir, filename);
    const sql = await fs.readFile(fullPath, 'utf8');

    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [filename],
      );
    }, pool);

    applied.push(filename);
    logger.info('Applied database migration', { filename });
  }

  return { applied, skipped };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const result = await migrate();
    logger.info('Database migrations complete', result);
  } catch (err) {
    logger.error('Database migration failed', { error: redact(err) });
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
