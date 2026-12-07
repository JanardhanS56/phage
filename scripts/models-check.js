import { pathToFileURL } from 'node:url';
import { getConfig } from '../src/config.js';
import { redact } from '../src/db/redact.js';
import { listProviderModels, loadLlmConfig } from '../src/llm/providers.js';

function getProviderKeys(cfg, provider) {
  switch (provider) {
    case 'nvidia':
      return cfg.nvidiaApiKeys;
    case 'openrouter':
      return cfg.openrouterApiKeys;
    case 'groq':
      return cfg.groqApiKeys;
    default:
      return [];
  }
}

function collectConfiguredModels(llmCfg) {
  const byProvider = {};
  for (const [tier, list] of Object.entries(llmCfg.tiers || {})) {
    for (const item of list || []) {
      if (!byProvider[item.provider]) byProvider[item.provider] = [];
      byProvider[item.provider].push({ tier, model: item.model });
    }
  }
  return byProvider;
}

function filterInterestingModels(provider, ids) {
  if (provider === 'groq') {
    return ids.filter((id) => !/whisper|guard|tts|playai/i.test(id));
  }
  if (provider === 'openrouter') {
    return ids.filter((id) => id.endsWith(':free'));
  }
  if (provider === 'nvidia') {
    return ids.filter((id) =>
      /nemotron|llama-3|qwen|mistral|gemma|phi|vl/i.test(id),
    );
  }
  return ids;
}

/**
 * Query GET /models for each configured provider key and check configured tier models.
 * Never prints or returns secret API key values.
 */
export async function checkModels({
  cfg = getConfig(),
  llmCfg = loadLlmConfig(),
  listModelsFn = listProviderModels,
  out = console.log,
} = {}) {
  const configured = collectConfiguredModels(llmCfg);
  const allKeys = [
    ...cfg.nvidiaApiKeys,
    ...cfg.openrouterApiKeys,
    ...cfg.groqApiKeys,
  ];
  const report = {};

  for (const provider of Object.keys(llmCfg.providers || {})) {
    const keys = getProviderKeys(cfg, provider);
    report[provider] = { keys: [], checks: [], availableCount: 0 };

    if (keys.length === 0) {
      out(`[${provider}] no API keys configured`);
      continue;
    }

    const unionIds = new Set();
    for (let idx = 0; idx < keys.length; idx += 1) {
      const alias = `${provider}#${idx + 1}`;
      try {
        const ids = await listModelsFn(provider, keys[idx], { timeoutMs: 20_000 });
        for (const id of ids) unionIds.add(id);
        report[provider].keys.push({ alias, ok: true, count: ids.length });
        out(`[${provider}] ${alias}: ok (${ids.length} models)`);
      } catch (err) {
        const msg = redact(err?.message || String(err), allKeys);
        report[provider].keys.push({ alias, ok: false, error: msg });
        out(`[${provider}] ${alias}: ERROR ${msg}`);
      }
    }

    const availableList = [...unionIds].sort();
    report[provider].availableCount = availableList.length;

    for (const item of configured[provider] || []) {
      const isPlaceholder = item.model.startsWith('VERIFY:');
      const status = isPlaceholder
        ? 'PLACEHOLDER'
        : unionIds.has(item.model)
          ? 'AVAILABLE'
          : 'MISSING';
      report[provider].checks.push({ ...item, status });
      out(`  - [${item.tier}] ${item.model} => ${status}`);
    }

    const candidates = filterInterestingModels(provider, availableList).slice(0, 25);
    if (candidates.length > 0) {
      out(`  candidates (${candidates.length} shown): ${candidates.join(', ')}`);
    }
  }

  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkModels()
    .then((report) => {
      const anyKeyOk = Object.values(report).some((p) => p.keys.some((k) => k.ok));
      if (!anyKeyOk) process.exitCode = 1;
    })
    .catch((err) => {
      console.error('models:check failed:', err?.message || err);
      process.exitCode = 1;
    });
}
