import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { complete } from '../src/llm/router.js';

const PingSchema = z.object({
  ok: z.boolean(),
  pong: z.string(),
});

export async function runPing({ role = 'spec_normalizer', tier } = {}) {
  const result = await complete({
    role,
    tier,
    system: 'You are a health check endpoint. Reply with valid JSON only: {"ok": true, "pong": "phage"}.',
    user: 'Ping. Respond with {"ok": true, "pong": "phage"}.',
    schema: PingSchema,
    skipCache: true,
    mock: false,
  });

  return {
    ok: result.data.ok,
    data: result.data,
    role: result.role,
    tier: result.tier,
    provider: result.provider,
    model: result.model,
    keyAlias: result.keyAlias,
    latencyMs: result.latencyMs,
    usage: result.usage,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const role = process.argv[2] || 'spec_normalizer';
  const tier = process.argv[3] || undefined;
  runPing({ role, tier })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error('llm-ping failed:', err?.message || err);
      process.exitCode = 1;
    });
}
