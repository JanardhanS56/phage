import { z } from 'zod';
import { complete } from '../llm/router.js';

const SiteMapSummarySchema = z.object({
  summary: z.string().min(1),
  keyFlows: z.array(z.string()).default([]),
  authAreas: z.array(z.string()).default([]),
});

/**
 * Build a compact site map from crawled pages, with one optional fast-tier LLM summary.
 * @param {Array<any>} pages
 * @param {{
 *   runId?: string,
 *   summarize?: boolean,
 *   db?: unknown,
 *   llmOptions?: Record<string, any>
 * }} [options]
 */
export async function buildSiteMap(pages = [], options = {}) {
  const compactPages = (pages || []).map((p) => ({
    url: p.url,
    title: p.title || '',
    depth: p.depth ?? 0,
    requiresAuth: Boolean(p.requiresAuth),
    formsCount: Array.isArray(p.forms) ? p.forms.length : 0,
    linksCount: Array.isArray(p.links) ? p.links.length : 0,
  }));

  const forms = (pages || []).flatMap((p) =>
    (p.forms || []).map((f) => ({
      pageUrl: p.url,
      id: f.id || null,
      method: f.method || 'get',
      fields: (f.fields || []).map((fld) => ({
        name: fld.name,
        type: fld.type,
        label: fld.label,
        required: Boolean(fld.required),
      })),
    })),
  );

  const authWalls = compactPages.filter((p) => p.requiresAuth).map((p) => p.url);

  let llmSummary = null;
  if (options.summarize !== false && compactPages.length > 0) {
    const res = await complete({
      runId: options.runId,
      role: 'explorer',
      tier: 'fast',
      system:
        'Summarize this crawled website map as JSON only: {"summary":"...","keyFlows":["..."],"authAreas":["..."]}. Be concise.',
      user: JSON.stringify({ pages: compactPages, forms, authWalls }),
      schema: SiteMapSummarySchema,
      db: options.db,
      ...(options.llmOptions || {}),
    });
    llmSummary = res.data;
  }

  return {
    pageCount: compactPages.length,
    pages: compactPages,
    forms,
    authWalls,
    llmSummary,
  };
}
