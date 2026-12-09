import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import {
  createRun,
  getArtifact,
  getFinding,
  getRun,
  getRunStats,
  labelFinding,
  listArtifacts,
  listRecentEvents,
  listRuns,
  listSpecs,
} from '../db/repo.js';
import { getRunDiagnostics } from '../ops/diagnostics.js';
import { getOpsSummary, getPrometheusMetrics } from '../ops/metrics.js';
import { getMissingLlmKeysStatus } from '../orchestrator/errors.js';
import {
  getPendingAsk,
  submitUserAnswer,
  triggerTestAsk,
} from '../orchestrator/run.js';
import { assembleReportData } from '../report/build.js';
import { renderHtmlReport } from '../report/templates/html.js';
import { renderMarkdownReport } from '../report/templates/markdown.js';
import { rateLimitRuns } from '../security/ratelimit.js';
import { assertSafeNavigationChain, SsrfError } from '../security/ssrf.js';
import { ingestAndSaveSpecs } from '../spec/ingest.js';
import { cancelRun, enqueueRun, getQueueStatus } from './queue.js';
import { handleSse, UUID_RE } from './sse.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 2 * 1024 * 1024,
    files: 10,
  },
});

function parseBoolField(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return defaultValue;
}

const CreateRunSchema = z.object({
  url: z
    .string()
    .trim()
    .optional()
    .refine((val) => {
      if (!val) return true;
      try {
        const u = new URL(val);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'A valid http(s) URL is required'),
  replayOf: z.string().uuid('replay_of must be a valid UUID').optional().nullable(),
  mode: z.enum(['full', 'explore_only', 'replay', 'exploratory_nospec']).optional(),
  notes: z.string().trim().max(2000).optional().default(''),
  specText: z.string().max(500_000).optional().default(''),
  maxPages: z.coerce.number().int().min(1).max(200).optional(),
  authorizationConfirmed: z.boolean(),
  consentTraining: z.boolean().default(false),
  allowDestructive: z.boolean().default(false),
  testAskUser: z.boolean().default(false),
});

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.md') return 'text/markdown; charset=utf-8';
  if (ext === '.html') return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}

function maybeMultipart(req, res, next) {
  if (req.is('multipart/form-data')) {
    return upload.array('specFiles', 10)(req, res, next);
  }
  return next();
}

function validateUuidParam(req, res) {
  const id = req.params?.id;
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: 'Invalid UUID parameter' });
    return null;
  }
  return id;
}

function findPendingAskInEvents(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (evt.type === 'status' && evt.payload?.state === 'ANSWERED') {
      return null;
    }
    if (evt.type === 'ask_user') {
      return {
        kind: evt.payload?.kind || 'info',
        role: evt.role || 'orchestrator',
        question: evt.payload?.question || 'User input requested',
        fields: Array.isArray(evt.payload?.fields) ? evt.payload.fields : ['response'],
      };
    }
  }
  return null;
}

function findActiveRateLimitInEvents(run, events) {
  if (run.status !== 'running' && run.status !== 'waiting_user') return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (evt.type === 'done') return null;
    if (evt.type === 'llm_call' && evt.payload?.ok) return null;
    if (evt.type === 'status') {
      if (evt.payload?.state === 'RATE_LIMITED') {
        return {
          active: true,
          message:
            evt.payload?.message ||
            'All LLM providers are rate-limited; waiting for cooldown.',
          retryAfterMs: evt.payload?.retryAfterMs ?? null,
          seq: evt.seq ?? null,
          ts: evt.ts ?? null,
        };
      }
      return null;
    }
  }
  return null;
}

async function restoreRunLiveOverlays(run, db) {
  const liveAsk = getPendingAsk(run.id);
  const needsEvents = run.status === 'running' || run.status === 'waiting_user';
  const events = needsEvents ? await listRecentEvents(run.id, 30, db) : [];
  const pendingAsk =
    liveAsk || (run.status === 'waiting_user' ? findPendingAskInEvents(events) : null);
  const rateLimit = findActiveRateLimitInEvents(run, events);
  return { pendingAsk, rateLimit };
}

/**
 * Register Phase 2 REST + SSE API routes on the Express app.
 * @param {import('express').Express} app
 * @param {{
 *   db?: unknown,
 *   config?: ReturnType<typeof getConfig>,
 *   enqueue?: (runId: string, opts?: unknown) => unknown,
 *   cancel?: (runId: string, opts?: unknown) => Promise<unknown>,
 *   queueStatus?: () => unknown,
 *   assertTargetUrl?: (url: string, opts?: unknown) => Promise<unknown>,
 *   runRateLimiter?: import('express').RequestHandler,
 * }} [deps]
 */
export function registerRoutes(app, deps = {}) {
  const getDb = () => deps.db || getPool();
  const getCfg = () => deps.config || getConfig();
  const enqueue = deps.enqueue || enqueueRun;
  const cancel = deps.cancel || cancelRun;
  const queueStatus = deps.queueStatus || getQueueStatus;
  const assertTargetUrl = deps.assertTargetUrl || assertSafeNavigationChain;
  const runLimiter = deps.runRateLimiter || rateLimitRuns;

  app.post('/api/runs', runLimiter, maybeMultipart, async (req, res, next) => {
    try {
      const body = req.body || {};
      const cfg = getCfg();

      const rawInput = {
        url: body.url,
        replayOf: body.replay_of ?? body.replayOf ?? null,
        mode: body.mode || undefined,
        notes: body.notes ?? '',
        specText: body.spec_text ?? body.specText ?? '',
        maxPages: body.max_pages ?? body.maxPages ?? cfg.maxPagesPerRun,
        authorizationConfirmed: parseBoolField(
          body.authorization_confirmed ?? body.authorizationConfirmed,
          false,
        ),
        consentTraining: parseBoolField(
          body.consent_training ?? body.consentTraining,
          false,
        ),
        allowDestructive: parseBoolField(
          body.allow_destructive ?? body.allowDestructive,
          false,
        ),
        testAskUser: parseBoolField(
          body.test_ask_user ?? body.testAskUser,
          false,
        ),
      };

      const parsed = CreateRunSchema.safeParse(rawInput);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid run payload',
        });
      }

      const data = parsed.data;
      if (!data.authorizationConfirmed) {
        return res.status(400).json({
          error: 'authorization_confirmed is required before starting a run',
        });
      }
      if (!data.url && !data.replayOf) {
        return res.status(400).json({
          error: 'A valid http(s) URL is required',
        });
      }

      const db = getDb();
      let sourceRun = null;
      if (data.replayOf) {
        sourceRun = await getRun(data.replayOf, db);
        if (!sourceRun) {
          return res.status(404).json({ error: 'Source run for replay_of not found' });
        }
      }

      const targetUrl = data.url || sourceRun.url;
      try {
        await assertTargetUrl(targetUrl, {
          allowPrivateTargets: cfg.allowPrivateTargets,
        });
      } catch (err) {
        if (err instanceof SsrfError || err?.name === 'SsrfError') {
          return res.status(err.statusCode || 400).json({ error: err.message });
        }
        throw err;
      }

      const qStatus = queueStatus();
      const maxQueue = Number(deps.maxQueueSize ?? process.env.MAX_QUEUE_SIZE ?? 10);
      if (
        qStatus &&
        qStatus.activeCount >= (qStatus.maxConcurrentRuns ?? 1) &&
        qStatus.queuedCount >= maxQueue
      ) {
        return res.status(429).json({
          error: `Run queue is full (${qStatus.activeCount} active, ${qStatus.queuedCount} queued; limit ${maxQueue}). Please wait for an active run to finish.`,
          queue: qStatus,
        });
      }

      const files = Array.isArray(req.files) ? req.files : [];
      const hasSpec = Boolean(data.specText.trim()) || files.length > 0;
      const mode = data.replayOf ? 'replay' : data.mode || (hasSpec ? 'full' : 'exploratory_nospec');

      const run = await createRun(
        {
          url: targetUrl,
          mode,
          replayOf: data.replayOf || null,
          authorizationConfirmed: true,
          consentTraining: data.consentTraining,
          allowDestructive: data.allowDestructive,
          config: {
            maxPages: data.maxPages ?? cfg.maxPagesPerRun,
            ...(data.notes ? { notes: data.notes } : {}),
            ...(data.testAskUser ? { testAskUser: true } : {}),
          },
        },
        db,
      );

      const ingested =
        mode === 'replay'
          ? { savedSpecs: [], requirements: [] }
          : await ingestAndSaveSpecs(
              { runId: run.id, mode, specText: data.specText, files },
              { db, config: cfg, mock: deps.llmMock ?? cfg.llmMock },
            );

      const queue = enqueue(run.id, { db, config: cfg });
      return res.status(201).json({
        run,
        queue,
        specs: ingested.savedSpecs,
        requirementsCount: ingested.requirements.length,
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/runs', async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number.parseInt(req.query.limit || '50', 10) || 50, 1), 100);
      const offset = Math.max(Number.parseInt(req.query.offset || '0', 10) || 0, 0);
      const status = req.query.status ? String(req.query.status) : null;
      const projectId = req.query.projectId ? String(req.query.projectId) : null;

      const runs = await listRuns({ limit, offset, status, projectId }, getDb());
      return res.status(200).json({ runs, queue: queueStatus() });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/runs/:id', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const db = getDb();
      const run = await getRun(id, db);
      if (!run) {
        return res.status(404).json({ error: 'Run not found' });
      }

      const [specs, artifacts, stats, overlays] = await Promise.all([
        listSpecs(id, db),
        listArtifacts(id, db),
        getRunStats(id, db),
        restoreRunLiveOverlays(run, db),
      ]);

      return res.status(200).json({
        run,
        specs,
        artifacts,
        stats,
        pendingAsk: overlays.pendingAsk,
        rateLimit: overlays.rateLimit,
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/runs/:id/events', async (req, res, next) => {
    try {
      await handleSse(req, res, { db: getDb() });
    } catch (err) {
      if (!res.headersSent) return next(err);
    }
  });

  app.post('/api/runs/:id/answer', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const body = req.body || {};
      const answers =
        body.answers && typeof body.answers === 'object'
          ? body.answers
          : body.answer !== undefined
            ? { response: body.answer }
            : body;

      const result = await submitUserAnswer(id, answers, { db: getDb() });
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(200).json({ ok: true, runStatus: result.runStatus });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/runs/:id/cancel', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const result = await cancel(id, { db: getDb() });
      if (!result.ok) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      return res.status(200).json({ ok: true, where: result.where, run: result.run || null });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/runs/:id/test-ask', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const body = req.body || {};
      const result = await triggerTestAsk(
        id,
        {
          kind: body.kind || 'info',
          role: body.role || 'orchestrator',
          question: body.question || 'Test ask_user prompt: enter a note or confirm.',
          fields: Array.isArray(body.fields) && body.fields.length ? body.fields : ['note'],
        },
        { db: getDb() },
      );

      if (!result) {
        return res.status(404).json({ error: 'Run not found' });
      }
      return res.status(200).json({ ok: true, ...result });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/artifacts/:id', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const artifact = await getArtifact(id, getDb());
      if (!artifact) {
        return res.status(404).json({ error: 'Artifact not found' });
      }

      const rootDir = path.resolve(getCfg().artifactsDir);
      const targetPath = path.resolve(rootDir, artifact.path);
      if (!targetPath.startsWith(rootDir + path.sep) && targetPath !== rootDir) {
        return res.status(403).json({ error: 'Forbidden artifact path' });
      }

      try {
        await fs.access(targetPath);
      } catch {
        return res.status(404).json({ error: 'Artifact file missing on disk' });
      }

      res.setHeader('Content-Type', contentTypeForPath(targetPath));
      return res.sendFile(targetPath);
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/runs/:id/report', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const db = getDb();
      const run = await getRun(id, db);
      if (!run) {
        return res.status(404).json({ error: 'Run not found' });
      }

      const report = await assembleReportData(id, { db, run });
      const format = String(req.query.format || '').toLowerCase();
      if (format === 'md' || format === 'markdown') {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="phage-report-${id}.md"`);
        return res.status(200).send(renderMarkdownReport(report));
      }
      if (format === 'html') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="phage-report-${id}.html"`);
        return res.status(200).send(renderHtmlReport(report));
      }
      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="phage-report-${id}.json"`);
        return res.status(200).send(JSON.stringify(report, null, 2));
      }

      return res.status(200).json(report);
    } catch (err) {
      return next(err);
    }
  });

  const LabelFindingSchema = z.object({
    humanLabel: z.enum(['true_bug', 'false_positive', 'bad_test', 'duplicate']),
    humanNote: z.string().max(2000).optional().nullable(),
  });

  app.patch('/api/findings/:id', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const body = req.body || {};
      const parsed = LabelFindingSchema.safeParse({
        humanLabel: body.humanLabel ?? body.human_label,
        humanNote: body.humanNote ?? body.human_note ?? null,
      });
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid finding label payload',
        });
      }

      const db = getDb();
      const existing = await getFinding(id, db);
      if (!existing) {
        return res.status(404).json({ error: 'Finding not found' });
      }

      const updated = await labelFinding(id, parsed.data, db);
      return res.status(200).json({ finding: updated });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/runs/:id/diagnostics', async (req, res, next) => {
    try {
      const id = validateUuidParam(req, res);
      if (!id) return;

      const diagnostics = await getRunDiagnostics(id, { db: getDb() });
      if (!diagnostics) {
        return res.status(404).json({ error: 'Run not found' });
      }

      const wantsDownload = req.query.download === '1' || req.query.download === 'true';
      if (wantsDownload) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="phage-diagnostics-${id}.json"`);
        return res.status(200).send(JSON.stringify(diagnostics, null, 2));
      }

      return res.status(200).json(diagnostics);
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/system/status', (_req, res) => {
    const status = getMissingLlmKeysStatus(getCfg());
    return res.status(200).json({ ok: true, ...status });
  });

  app.get('/api/ops/summary', async (_req, res, next) => {
    try {
      const db = deps.db || (getCfg().databaseUrl ? getPool() : null);
      const summary = await getOpsSummary({
        db,
        queueStatus,
        ...(deps.keyPool ? { keyPool: deps.keyPool } : {}),
        ...(deps.circuitBreakers ? { circuitBreakers: deps.circuitBreakers } : {}),
      });
      return res.status(200).json(summary);
    } catch (err) {
      return next(err);
    }
  });

  app.get('/metrics', async (_req, res, next) => {
    try {
      const db = deps.db || (getCfg().databaseUrl ? getPool() : null);
      const text = await getPrometheusMetrics({
        db,
        queueStatus,
        ...(deps.keyPool ? { keyPool: deps.keyPool } : {}),
        ...(deps.circuitBreakers ? { circuitBreakers: deps.circuitBreakers } : {}),
      });
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return res.status(200).send(text);
    } catch (err) {
      return next(err);
    }
  });
}
