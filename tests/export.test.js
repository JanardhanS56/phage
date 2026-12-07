import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assignSiteSplits,
  exportDataset,
  extractSiteHost,
  scrubPiiAndSecrets,
} from '../src/export/dataset.js';

function createExportFixtureDb() {
  const runs = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      url: 'https://alpha.example.com/app',
      mode: 'full',
      status: 'completed',
      consent_training: true,
      created_at: '2026-12-01T10:00:00Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      url: 'https://beta.example.org/shop',
      mode: 'full',
      status: 'completed',
      consent_training: true,
      created_at: '2026-12-02T10:00:00Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      url: 'https://private.example.net/admin',
      mode: 'full',
      status: 'completed',
      consent_training: false,
      created_at: '2026-12-03T10:00:00Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      url: 'https://private.example.net/billing',
      mode: 'full',
      status: 'completed',
      consent_training: null,
      created_at: '2026-12-04T10:00:00Z',
    },
  ];

  const eventsByRun = {
    '11111111-1111-4111-8111-111111111111': [
      {
        id: 1,
        run_id: '11111111-1111-4111-8111-111111111111',
        seq: 1,
        ts: '2026-12-01T10:00:01Z',
        type: 'heartbeat',
        role: 'orchestrator',
        payload: {},
      },
      {
        id: 2,
        run_id: '11111111-1111-4111-8111-111111111111',
        seq: 2,
        ts: '2026-12-01T10:00:02Z',
        type: 'action',
        role: 'operator',
        payload: {
          action: 'fill',
          value: '{{cred.admin.password}}',
          note: 'Logged in as alice.tester@example.com with SuperSecretPass!99',
          redirect: 'https://alpha.example.com/cb?access_token=abc123secret&page=1',
        },
      },
    ],
    '22222222-2222-4222-8222-222222222222': [
      {
        id: 3,
        run_id: '22222222-2222-4222-8222-222222222222',
        seq: 1,
        ts: '2026-12-02T10:00:02Z',
        type: 'test_pass',
        role: 'executor',
        payload: { localId: 'T1', contact: '+1-555-234-5678' },
      },
    ],
    '33333333-3333-4333-8333-333333333333': [
      {
        id: 4,
        run_id: '33333333-3333-4333-8333-333333333333',
        seq: 1,
        ts: '2026-12-03T10:00:02Z',
        type: 'action',
        role: 'operator',
        payload: { marker: 'NON_CONSENTED_MARKER_XYZ' },
      },
    ],
  };

  const llmCallsByRun = {
    '11111111-1111-4111-8111-111111111111': [
      {
        id: 'llm-1',
        run_id: '11111111-1111-4111-8111-111111111111',
        role: 'planner',
        tier: 'smart',
        model: 'test-smart',
        prompt_version: '1',
        skills: ['form-testing'],
        ok: true,
        request: { user: 'Plan tests for {{cred.admin.email}} with key gsk_test1234567890' },
        response: { tests: [{ local_id: 'T1', title: 'Login flow' }] },
      },
      {
        id: 'llm-2',
        run_id: '11111111-1111-4111-8111-111111111111',
        role: 'operator',
        tier: 'fast',
        model: 'test-fast',
        prompt_version: '1',
        skills: ['login-flow'],
        ok: true,
        request: { user: 'Cookie sessionid=xyz987cookie; body {"password":"InlineJsonPassword!"}' },
        response: { action: 'click', ref: 'e2' },
      },
      {
        id: 'llm-3',
        run_id: '11111111-1111-4111-8111-111111111111',
        role: 'healer',
        tier: 'fast',
        model: 'test-fast',
        prompt_version: '1',
        ok: true,
        request: { user: 'Heal locator button[name=Submit]' },
        response: { locator: { strategy: 'role', role: 'button', name: 'Sign in' } },
      },
      {
        id: 'llm-4',
        run_id: '11111111-1111-4111-8111-111111111111',
        role: 'triage',
        tier: 'smart',
        model: 'test-smart',
        prompt_version: '1',
        ok: true,
        request: { user: 'Triage T2 checkout failure nvapi-secret987654321' },
        response: { verdict: 'app_bug', severity: 'major', confidence: 0.9, explanation: '500 error' },
      },
    ],
    '22222222-2222-4222-8222-222222222222': [
      {
        id: 'llm-5',
        run_id: '22222222-2222-4222-8222-222222222222',
        role: 'planner',
        tier: 'smart',
        model: 'test-smart',
        prompt_version: '1',
        skills: [],
        ok: true,
        request: { user: 'Plan shop tests' },
        response: { tests: [{ local_id: 'T1', title: 'Browse catalog' }] },
      },
    ],
    '33333333-3333-4333-8333-333333333333': [
      {
        id: 'llm-6',
        run_id: '33333333-3333-4333-8333-333333333333',
        role: 'planner',
        tier: 'smart',
        model: 'test-smart',
        ok: true,
        request: { user: 'NON_CONSENTED_MARKER_XYZ' },
        response: { tests: [] },
      },
    ],
  };

  const findingsByRun = {
    '11111111-1111-4111-8111-111111111111': [
      {
        id: 'find-1',
        run_id: '11111111-1111-4111-8111-111111111111',
        test_result_id: 'res-2',
        kind: 'app_bug',
        severity: 'major',
        title: 'Checkout returns 500 for bob@company.org',
        explanation: 'Server returned 500 with Bearer topsecretbearer123',
        requirement_id: 'R2',
        page_url: 'https://alpha.example.com/checkout',
        confidence: 0.9,
        verdict_model: 'test-smart',
        human_label: 'true_bug',
        human_note: 'Confirmed against staging',
        labeled_at: '2026-12-01T11:00:00Z',
      },
    ],
    '44444444-4444-4444-8444-444444444444': [
      {
        id: 'find-secret',
        run_id: '44444444-4444-4444-8444-444444444444',
        kind: 'app_bug',
        severity: 'critical',
        title: 'NON_CONSENTED_MARKER_XYZ finding',
      },
    ],
  };

  const resultsByRun = {
    '11111111-1111-4111-8111-111111111111': [
      {
        id: 'res-1',
        test_case_id: 'tc-1',
        local_id: 'T1',
        test_title: 'Login flow',
        status: 'passed',
        heals: 1,
        evidence: { heals: [{ step: 1, from: 'btn', to: 'Sign in' }] },
      },
      {
        id: 'res-2',
        test_case_id: 'tc-2',
        local_id: 'T2',
        test_title: 'Checkout',
        status: 'failed',
        failed_step: 2,
        error: 'HTTP 500',
        heals: 0,
      },
    ],
  };

  return {
    // Intentionally return ALL runs on SELECT FROM runs (ignoring WHERE) to prove JS consent gate also enforces consent_training === true.
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('COUNT(*)') && sql.includes('FROM runs')) {
        return { rows: [{ cnt: runs.filter((r) => r.consent_training !== true).length }] };
      }
      if (sql.includes('FROM runs')) {
        return { rows: runs };
      }
      const runId = params[0];
      if (sql.includes('FROM agent_events')) return { rows: eventsByRun[runId] || [] };
      if (sql.includes('FROM llm_calls')) return { rows: llmCallsByRun[runId] || [] };
      if (sql.includes('FROM findings')) return { rows: findingsByRun[runId] || [] };
      if (sql.includes('FROM test_results')) return { rows: resultsByRun[runId] || [] };
      if (sql.includes('FROM specs')) return { rows: [{ id: 'spec-1' }] };
      if (sql.includes('FROM test_cases')) return { rows: [{ id: 'tc-1' }, { id: 'tc-2' }] };
      if (sql.includes('FROM site_pages')) return { rows: [{ id: 'sp-1' }] };
      return { rows: [] };
    }),
  };
}

describe('Phase 13 – Dataset export, consent gate, PII scrubbing, and site splits', () => {
  const tempDirs = [];

  afterEach(async () => {
    while (tempDirs.length) {
      await fs.rm(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('splits train/validation deterministically by site host with zero host overlap', () => {
    expect(extractSiteHost('https://App.Example.COM/login')).toBe('app.example.com');
    const splits = assignSiteSplits([
      'a.example.com',
      'b.example.org',
      'c.example.net',
      'd.example.io',
      'e.example.dev',
    ]);
    const train = [...splits.entries()].filter(([, s]) => s === 'train').map(([h]) => h);
    const val = [...splits.entries()].filter(([, s]) => s === 'val').map(([h]) => h);
    expect(train.length).toBeGreaterThanOrEqual(1);
    expect(val.length).toBeGreaterThanOrEqual(1);
    expect(train.some((h) => val.includes(h))).toBe(false);
  });

  it('scrubs secrets, emails, phones, tokens, and cookies while keeping {{cred.*}} placeholders', () => {
    const cleaned = scrubPiiAndSecrets(
      {
        placeholder: '{{cred.admin.password}}',
        email: 'Contact jane.doe@acme.io for help',
        url: 'https://x.test/cb?token=secretTok99&ok=1',
        cookie: 'sessionid=cookieVal42; theme=dark',
        headerText: 'Cookie: sessionid=cookieVal42; theme=dark',
        key: 'sk-live1234567890abcdef',
        vaultVal: 'MyVaultPass!123',
      },
      ['MyVaultPass!123'],
    );
    expect(cleaned.placeholder).toBe('{{cred.admin.password}}');
    expect(cleaned.email).toBe('Contact [EMAIL_REDACTED] for help');
    expect(cleaned.url).toBe('https://x.test/cb?token=[REDACTED]&ok=1');
    expect(cleaned.cookie).toBe('[REDACTED]');
    expect(cleaned.headerText).toBe('Cookie: sessionid=[REDACTED]; theme=dark');
    expect(cleaned.key).toBe('[REDACTED]');
    expect(cleaned.vaultVal).toBe('[REDACTED]');
  });

  it('exports only consented runs, generates all 4 JSONL datasets + DATASET_CARD.md, and leaks zero secrets/PII', async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-export-'));
    tempDirs.push(outDir);

    const db = createExportFixtureDb();
    const summary = await exportDataset({
      outDir,
      db,
      extraSecrets: ['SuperSecretPass!99'],
    });

    expect(summary.consentedRuns).toBe(2);
    expect(summary.excludedNonConsented).toBe(2);
    expect(Object.keys(summary.sites).sort()).toEqual(['alpha.example.com', 'beta.example.org']);
    expect(summary.counts.trajectories.total).toBe(3); // 1 action + 1 operator_step (alpha) + 1 test_pass (beta); heartbeat excluded
    expect(summary.counts.planner.total).toBe(2);
    expect(summary.counts.triage.total).toBe(1);
    expect(summary.counts.healer.total).toBe(2); // 1 healer_llm + 1 healed_result
    expect(summary.triageLabels.true_bug).toBe(1);

    const filesToCheck = [
      'trajectories.jsonl',
      'planner.jsonl',
      'triage.jsonl',
      'healer.jsonl',
      'train/trajectories.jsonl',
      'val/trajectories.jsonl',
      'train/planner.jsonl',
      'val/planner.jsonl',
      'train/triage.jsonl',
      'val/triage.jsonl',
      'train/healer.jsonl',
      'val/healer.jsonl',
      'DATASET_CARD.md',
    ];

    let allText = '';
    for (const rel of filesToCheck) {
      const content = await fs.readFile(path.join(outDir, rel), 'utf8');
      allText += `\n${content}`;
      if (rel.endsWith('.jsonl') && content.trim()) {
        for (const line of content.trim().split('\n')) {
          expect(() => JSON.parse(line)).not.toThrow();
        }
      }
    }

    const forbidden = [
      'private.example.net',
      'NON_CONSENTED_MARKER_XYZ',
      'SuperSecretPass!99',
      'alice.tester@example.com',
      'bob@company.org',
      'abc123secret',
      'gsk_test1234567890',
      'xyz987cookie',
      'InlineJsonPassword!',
      'nvapi-secret987654321',
      'topsecretbearer123',
      '+1-555-234-5678',
    ];
    for (const needle of forbidden) {
      expect(allText).not.toContain(needle);
    }

    // {{cred.*}} placeholders remain intact
    expect(allText).toContain('{{cred.admin.password}}');
    expect(allText).toContain('{{cred.admin.email}}');

    const card = await fs.readFile(path.join(outDir, 'DATASET_CARD.md'), 'utf8');
    expect(card).toContain('2 consented runs exported; 2 non-consented runs excluded');
    expect(card).toContain('alpha.example.com');
    expect(card).toContain('beta.example.org');
  });
});
