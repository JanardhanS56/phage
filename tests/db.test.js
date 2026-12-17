import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { buildPoolConfig, getDatabaseUrl, hasDatabaseConfig } from '../src/db/pool.js';
import {
  resetVaultValuesProvider,
  setVaultValuesProvider,
} from '../src/db/redact.js';
import {
  createExperiment,
  createProject,
  createRun,
  getArtifact,
  getLlmCache,
  getMaxEventSeq,
  getProject,
  getRun,
  getRunStats,
  insertArtifact,
  insertEvent,
  insertFinding,
  insertLlmCall,
  insertResult,
  insertSpec,
  insertTestCase,
  labelFinding,
  listArtifacts,
  listEvents,
  listRecentEvents,
  listRuns,
  listSpecs,
  markStaleRunsInterrupted,
  setLlmCache,
  updateRun,
  upsertSitePage,
} from '../src/db/repo.js';

function createMockDb(handlers = {}) {
  const calls = [];
  const client = {
    query: vi.fn(async (sql, params = []) => {
      calls.push({ sql, params });
      if (handlers.onQuery) return handlers.onQuery(sql, params);
      return { rows: [{ id: 'mock-id' }] };
    }),
    release: vi.fn(),
  };

  return {
    calls,
    client,
    query: client.query,
    connect: vi.fn(async () => client),
  };
}

describe('db/pool', () => {
  const originalTestDb = process.env.TEST_DATABASE_URL;
  const originalDb = process.env.DATABASE_URL;
  const pgKeys = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSSLMODE'];
  const originalPg = Object.fromEntries(pgKeys.map((k) => [k, process.env[k]]));

  afterEach(() => {
    resetConfig();
    if (originalTestDb === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = originalTestDb;
    if (originalDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDb;
    for (const k of pgKeys) {
      if (originalPg[k] === undefined) delete process.env[k];
      else process.env[k] = originalPg[k];
    }
  });

  it('throws a clear error when DATABASE_URL is missing', () => {
    delete process.env.TEST_DATABASE_URL;
    delete process.env.DATABASE_URL;
    for (const k of pgKeys) delete process.env[k];
    expect(() => getDatabaseUrl(undefined, { databaseUrl: '' })).toThrow(
      /DATABASE_URL is missing/,
    );
  });

  it('falls back to PG* environment variables when DATABASE_URL is empty', () => {
    delete process.env.TEST_DATABASE_URL;
    delete process.env.DATABASE_URL;
    const url = getDatabaseUrl(
      undefined,
      { databaseUrl: '' },
      {
        PGHOST: 'db.infriqa.local',
        PGPORT: '5432',
        PGDATABASE: 'phage',
        PGUSER: 'admin',
        PGPASSWORD: 'pw+1',
      },
    );
    expect(url).toBe('postgresql://admin:pw%2B1@db.infriqa.local:5432/phage');
    expect(buildPoolConfig(url).ssl).toEqual({ rejectUnauthorized: false });

    const explicit = getDatabaseUrl(
      undefined,
      { databaseUrl: 'postgresql://u:p@localhost:5432/explicit' },
      { PGHOST: 'db.infriqa.local', PGDATABASE: 'phage', PGUSER: 'admin' },
    );
    expect(explicit).toBe('postgresql://u:p@localhost:5432/explicit');
  });

  it('ignores TEST_DATABASE_URL in production and checks hasDatabaseConfig across modes', () => {
    const prodEnvWithFakeTest = {
      NODE_ENV: 'production',
      TEST_DATABASE_URL: 'postgresql://sim:sim@127.0.0.1:9999/sim',
    };
    expect(() =>
      getDatabaseUrl(undefined, { databaseUrl: '' }, prodEnvWithFakeTest),
    ).toThrow(/DATABASE_URL is missing/);
    expect(hasDatabaseConfig({ databaseUrl: '' }, prodEnvWithFakeTest)).toBe(false);

    const prodWithRealUrl = getDatabaseUrl(
      undefined,
      { databaseUrl: 'postgresql://prod:pw@db.example.com:5432/phage' },
      prodEnvWithFakeTest,
    );
    expect(prodWithRealUrl).toBe('postgresql://prod:pw@db.example.com:5432/phage');
    expect(
      hasDatabaseConfig(
        { databaseUrl: 'postgresql://prod:pw@db.example.com:5432/phage' },
        prodEnvWithFakeTest,
      ),
    ).toBe(true);

    const prodWithPgEnv = getDatabaseUrl(
      undefined,
      { databaseUrl: '' },
      {
        ...prodEnvWithFakeTest,
        PGHOST: 'pg.infriqa.internal',
        PGDATABASE: 'phage',
        PGUSER: 'admin',
      },
    );
    expect(prodWithPgEnv).toBe('postgresql://admin@pg.infriqa.internal:5432/phage');

    // Non-test CLI scripts prefer DATABASE_URL over TEST_DATABASE_URL, while test runs allow override.
    expect(
      getDatabaseUrl(
        undefined,
        { databaseUrl: 'postgresql://primary/db' },
        { NODE_ENV: 'development', TEST_DATABASE_URL: 'postgresql://test/db' },
      ),
    ).toBe('postgresql://primary/db');
    expect(
      getDatabaseUrl(
        undefined,
        { databaseUrl: 'postgresql://primary/db' },
        { NODE_ENV: 'test', TEST_DATABASE_URL: 'postgresql://test/db' },
      ),
    ).toBe('postgresql://test/db');
  });

  it('enables SSL for Neon URLs and disables SSL for localhost', () => {
    const neonCfg = buildPoolConfig(
      'postgresql://user:pw@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
    );
    expect(neonCfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(neonCfg.connectionString).not.toContain('sslmode=require');

    const localCfg = buildPoolConfig('postgresql://user:pw@localhost:5432/phage');
    expect(localCfg.ssl).toBe(false);
  });
});

describe('db/migrate', () => {
  it('applies SQL migrations in order and skips already applied ones', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-mig-'));
    await fs.writeFile(path.join(tmpDir, '002_second.sql'), 'CREATE TABLE b(id int);');
    await fs.writeFile(path.join(tmpDir, '001_first.sql'), 'CREATE TABLE a(id int);');
    await fs.writeFile(path.join(tmpDir, 'README.txt'), 'ignore me');

    const applied = new Set(['001_first.sql']);
    const db = createMockDb({
      onQuery: (sql) => {
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [...applied].map((filename) => ({ filename })) };
        }
        return { rows: [] };
      },
    });

    const result = await migrate({ pool: db, migrationsDir: tmpDir });
    expect(result).toEqual({
      applied: ['002_second.sql'],
      skipped: ['001_first.sql'],
    });
    expect(db.calls.some((c) => c.sql.includes('CREATE TABLE b'))).toBe(true);
    expect(db.calls.some((c) => c.sql.includes('CREATE TABLE a'))).toBe(false);
    expect(db.calls.some((c) => c.sql === 'COMMIT')).toBe(true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('rolls back failed migrations without recording them', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-mig-fail-'));
    await fs.writeFile(path.join(tmpDir, '001_bad.sql'), 'BAD SQL;');

    const db = createMockDb({
      onQuery: (sql) => {
        if (sql.includes('SELECT filename FROM schema_migrations')) return { rows: [] };
        if (sql === 'BAD SQL;') throw new Error('syntax error');
        return { rows: [] };
      },
    });

    await expect(migrate({ pool: db, migrationsDir: tmpDir })).rejects.toThrow('syntax error');
    expect(db.calls.some((c) => c.sql === 'ROLLBACK')).toBe(true);
    expect(db.calls.some((c) => c.sql.includes('INSERT INTO schema_migrations'))).toBe(false);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('applies real 002_track3_indexes_and_site_controls.sql after 001_init.sql', async () => {
    const db = createMockDb({
      onQuery: (sql) => {
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [{ filename: '001_init.sql' }] };
        }
        return { rows: [] };
      },
    });
    const res = await migrate({ pool: db });
    expect(res.applied).toEqual(['002_track3_indexes_and_site_controls.sql']);
    expect(res.skipped).toEqual(['001_init.sql']);
    expect(db.calls.some((c) => c.sql.includes('idx_specs_run_id'))).toBe(true);
  });
});

describe('db/repo', () => {
  afterEach(() => {
    resetVaultValuesProvider();
  });

  it('redacts secrets on all write operations', async () => {
    setVaultValuesProvider(() => ['VaultSecret!42']);
    const db = createMockDb();

    await createProject({ name: 'App', baseUrl: 'https://app.test', notes: 'VaultSecret!42' }, db);
    await getProject('p1', db);
    await createExperiment({ name: 'exp-1', notes: 'gsk_1234567890abcdef' }, db);
    await createRun({ url: 'https://app.test', authorizationConfirmed: true, config: { token: 'abc' } }, db);
    await updateRun('r1', { status: 'running', summary: { secret: 'hide', ok: 1 } }, db);
    await getRun('r1', db);
    await listRuns({ projectId: 'p1', status: 'running', limit: 10, offset: 0 }, db);
    await insertSpec({ runId: 'r1', format: 'md', rawText: 'Pass VaultSecret!42', requirements: [{ id: 'R1', text: 'gsk_1234567890abcdef' }] }, db);
    await upsertSitePage({ runId: 'r1', url: 'https://app.test', title: 'VaultSecret!42', ariaSnapshot: 'nvapi-1234567890ab', controls: [{ role: 'button', name: 'Save VaultSecret!42' }], links: ['https://app.test/next'] }, db);
    await insertTestCase({ runId: 'r1', localId: 'T1', title: 'Login VaultSecret!42', steps: [{ action: 'fill', value: '{{cred.user.password}}' }], origin: 'planner' }, db);
    await insertArtifact({ runId: 'r1', kind: 'screenshot', path: '/tmp/VaultSecret!42.png', bytes: 120 }, db);
    await insertResult({ testCaseId: 'tc1', status: 'fail', error: 'Boom VaultSecret!42', evidence: { password: 'raw' } }, db);
    await insertFinding({ runId: 'r1', kind: 'app_bug', title: 'Leak gsk_1234567890abcdef', explanation: 'VaultSecret!42' }, db);
    await labelFinding('f1', { humanLabel: 'true_bug', humanNote: 'Confirmed VaultSecret!42' }, db);
    await insertEvent({ runId: 'r1', seq: 1, type: 'action', role: 'operator', payload: { text: 'VaultSecret!42' } }, db);
    await listEvents('r1', { sinceSeq: 0 }, db);
    await insertLlmCall({ runId: 'r1', role: 'planner', error: 'VaultSecret!42', request: { apiKey: 'raw' }, response: { text: 'sk-1234567890abcdef' } }, db);
    await setLlmCache('hash-1', { text: 'VaultSecret!42' }, db);
    await getLlmCache('hash-1', db);

    const serializedParams = JSON.stringify(db.calls.map((c) => c.params));
    expect(serializedParams).not.toContain('VaultSecret!42');
    expect(serializedParams).not.toContain('gsk_1234567890abcdef');
    expect(serializedParams).not.toContain('nvapi-1234567890ab');
    expect(serializedParams).not.toContain('sk-1234567890abcdef');
    expect(serializedParams).toContain('{{cred.user.password}}');
  });

  it('reads artifacts, specs, max event seq, and run stats', async () => {
    const db = createMockDb({
      onQuery: (sql) => {
        if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: 7 }] };
        if (sql.includes('AS events')) {
          return { rows: [{ events: 7, findings: 1, test_cases: 2, llm_calls: 3, tokens: 450 }] };
        }
        return { rows: [{ id: 'row-1' }] };
      },
    });

    expect(await getArtifact('a1', db)).toEqual({ id: 'row-1' });
    expect(await listArtifacts('r1', db)).toEqual([{ id: 'row-1' }]);
    expect(await listSpecs('r1', db)).toEqual([{ id: 'row-1' }]);
    expect(await getMaxEventSeq('r1', db)).toBe(7);
    expect(await getRunStats('r1', db)).toEqual({
      events: 7,
      findings: 1,
      test_cases: 2,
      llm_calls: 3,
      tokens: 450,
    });
    expect(await markStaleRunsInterrupted(db)).toEqual([{ id: 'row-1' }]);
  });

  it('fetches recent events in ascending seq order with bounded limit', async () => {
    const db = createMockDb({
      onQuery: () => ({
        rows: [
          { seq: 15, type: 'status' },
          { seq: 13, type: 'intent' },
          { seq: 14, type: 'action' },
        ],
      }),
    });

    const recent = await listRecentEvents('r1', 3, db);
    expect(recent.map((e) => e.seq)).toEqual([13, 14, 15]);
    expect(db.calls[0].sql).toContain('ORDER BY seq DESC');
    expect(db.calls[0].params).toEqual(['r1', 3]);
  });
});
