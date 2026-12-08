import { describe, expect, it } from 'vitest';
import {
  buildDatabaseUrlFromPgEnv,
  loadConfig,
  parseKeyList,
  safeConfigSummary,
} from '../src/config.js';
import { createLogger, defaultRedact } from '../src/logger.js';

describe('config', () => {
  it('loads defaults matching .env.example when env is empty', () => {
    const cfg = loadConfig({}, { loadDotenv: false });

    expect(cfg.port).toBe(8080);
    expect(cfg.headless).toBe(true);
    expect(cfg.nvidiaApiKeys).toEqual([]);
    expect(cfg.openrouterApiKeys).toEqual([]);
    expect(cfg.groqApiKeys).toEqual([]);
    expect(cfg.llmMock).toBe(false);
    expect(cfg.runLlmCallBudget).toBe(300);
    expect(cfg.runTokenBudget).toBe(400000);
    expect(cfg.databaseUrl).toBe('');
    expect(cfg.appSecret).toBe('');
    expect(cfg.artifactsDir).toBe('./data/artifacts');
    expect(cfg.maxConcurrentRuns).toBe(1);
    expect(cfg.maxPagesPerRun).toBe(40);
    expect(cfg.actionDelayMs).toBe(300);
    expect(cfg.askUserTimeoutMs).toBe(600000);
    expect(cfg.rateLimitMaxWaitMs).toBe(65000);
    expect(cfg.accessPasscode).toBe('');
    expect(cfg.rateLimitRunsPerHour).toBe(10);
    expect(cfg.allowPrivateTargets).toBe(false);
    expect(cfg.viewportWidth).toBe(1366);
    expect(cfg.viewportHeight).toBe(768);
    expect(cfg.llmFaultRate).toBe(0);
  });

  it('parses comma-separated key lists and typed values', () => {
    const cfg = loadConfig(
      {
        PORT: '3000',
        HEADLESS: '0',
        NVIDIA_API_KEYS: ' nvapi-one , , nvapi-two ',
        OPENROUTER_API_KEYS: 'sk-or-1,sk-or-2',
        GROQ_API_KEYS: 'gsk_alpha',
        LLM_MOCK: '1',
        ALLOW_PRIVATE_TARGETS: 'true',
        LLM_FAULT_RATE: '0.25',
        DATABASE_URL: 'postgres://user:pass@host/db',
        APP_SECRET: 'super-secret-value',
        ACCESS_PASSCODE: 'judge123',
      },
      { loadDotenv: false },
    );

    expect(cfg.port).toBe(3000);
    expect(cfg.headless).toBe(false);
    expect(cfg.nvidiaApiKeys).toEqual(['nvapi-one', 'nvapi-two']);
    expect(cfg.openrouterApiKeys).toEqual(['sk-or-1', 'sk-or-2']);
    expect(cfg.groqApiKeys).toEqual(['gsk_alpha']);
    expect(cfg.llmMock).toBe(true);
    expect(cfg.allowPrivateTargets).toBe(true);
    expect(cfg.llmFaultRate).toBe(0.25);

    const summary = safeConfigSummary(cfg);
    const serialized = JSON.stringify(cfg);
    expect(summary.providers.nvidiaKeyCount).toBe(2);
    expect(summary.hasDatabaseUrl).toBe(true);
    expect(serialized).not.toContain('nvapi-one');
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toContain('judge123');
    expect(serialized).not.toContain('postgres://');
  });

  it('throws on invalid typed values', () => {
    expect(() =>
      loadConfig({ PORT: 'not-a-number' }, { loadDotenv: false }),
    ).toThrow();
    expect(() =>
      loadConfig({ HEADLESS: 'maybe' }, { loadDotenv: false }),
    ).toThrow();
    expect(() =>
      loadConfig({ LLM_FAULT_RATE: '1.5' }, { loadDotenv: false }),
    ).toThrow();
  });

  it('parseKeyList handles strings and arrays cleanly', () => {
    expect(parseKeyList(undefined)).toEqual([]);
    expect(parseKeyList(' , a , b , ')).toEqual(['a', 'b']);
    expect(parseKeyList([' x ', '', 'y'])).toEqual(['x', 'y']);
  });

  it('assembles databaseUrl from PG* env vars when DATABASE_URL is blank without leaking it', () => {
    const url = buildDatabaseUrlFromPgEnv({
      PGHOST: 'pg.infriqa.internal',
      PGPORT: '5433',
      PGDATABASE: 'phage_db',
      PGUSER: 'phage_user',
      PGPASSWORD: 'p@ss/word#1',
      PGSSLMODE: 'require',
    });
    expect(url).toBe(
      'postgresql://phage_user:p%40ss%2Fword%231@pg.infriqa.internal:5433/phage_db?sslmode=require',
    );

    const cfg = loadConfig(
      {
        DATABASE_URL: '   ',
        PGHOST: 'pg.infriqa.internal',
        PGDATABASE: 'phage_db',
        PGUSER: 'phage_user',
        PGPASSWORD: 'secret',
      },
      { loadDotenv: false },
    );
    expect(cfg.databaseUrl).toBe('postgresql://phage_user:secret@pg.infriqa.internal:5432/phage_db');
    expect(safeConfigSummary(cfg).hasDatabaseUrl).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain('postgres://');
  });
});

describe('logger', () => {
  it('writes structured JSON with runId and redacts secrets', () => {
    const lines = [];
    const log = createLogger({
      runId: 'run-123',
      sink: (line) => lines.push(line),
    });

    log.info('Calling provider with nvapi-secretkey12345', {
      password: 'hunter2',
      token: 'gsk_1234567890abcdef',
      nested: { authorization: 'Bearer topsecretjwt' },
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.level).toBe('info');
    expect(parsed.runId).toBe('run-123');
    expect(parsed.msg).not.toContain('nvapi-secretkey12345');
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.token).toBe('[REDACTED]');
    expect(parsed.nested.authorization).toBe('[REDACTED]');
    expect(defaultRedact('postgres://u:pw@db.example/app')).toBe(
      'postgres://u:[REDACTED]@db.example/app',
    );
  });
});
