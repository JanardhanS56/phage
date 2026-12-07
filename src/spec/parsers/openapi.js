import { load as loadYaml } from 'js-yaml';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

function resolveRef(doc, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = doc;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return null;
    cur = cur[part];
  }
  return cur && typeof cur === 'object' ? cur : null;
}

function collectSchemaFields(doc, schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 2) return [];
  const resolved = schema.$ref ? resolveRef(doc, schema.$ref) : schema;
  if (!resolved) return [];

  if (resolved.properties && typeof resolved.properties === 'object') {
    const required = new Set(Array.isArray(resolved.required) ? resolved.required : []);
    return Object.keys(resolved.properties).map((k) => (required.has(k) ? `${k}*` : k));
  }
  if (resolved.items) {
    return collectSchemaFields(doc, resolved.items, depth + 1);
  }
  return [];
}

function extractBodyFields(doc, operation) {
  const jsonBody = operation?.requestBody?.content?.['application/json']?.schema;
  if (jsonBody) return collectSchemaFields(doc, jsonBody);

  const formBody = operation?.requestBody?.content?.['multipart/form-data']?.schema;
  if (formBody) return collectSchemaFields(doc, formBody);

  const params = Array.isArray(operation?.parameters) ? operation.parameters : [];
  const bodyParam = params.find((p) => p?.in === 'body' && p?.schema);
  if (bodyParam) return collectSchemaFields(doc, bodyParam.schema);
  return [];
}

function formatOperationRequirement(doc, routePath, method, operation, pathParams = []) {
  const opTitle = String(operation?.summary || operation?.operationId || '').trim();
  const desc = String(operation?.description || '').replace(/\s+/g, ' ').trim();
  const label = `${method.toUpperCase()} ${routePath}${opTitle ? ` (${opTitle})` : ''}`;

  const allParams = [...pathParams, ...(Array.isArray(operation?.parameters) ? operation.parameters : [])];
  const paramNames = allParams
    .filter((p) => p && p.in !== 'body' && p.name)
    .map((p) => (p.required ? `${p.name}*` : p.name));

  const bodyFields = extractBodyFields(doc, operation);
  const inputs = [...new Set([...paramNames, ...bodyFields])];

  const responses = operation?.responses && typeof operation.responses === 'object'
    ? Object.entries(operation.responses).map(([code, res]) => {
        const resDesc = String(res?.description || '').replace(/\s+/g, ' ').trim();
        return resDesc ? `${code} (${resDesc})` : code;
      })
    : [];

  const requiresAuth =
    (Array.isArray(operation?.security) && operation.security.length > 0) ||
    (!operation?.security && Array.isArray(doc?.security) && doc.security.length > 0);

  const clauses = [label];
  if (desc && desc.toLowerCase() !== opTitle.toLowerCase()) clauses.push(desc);
  if (inputs.length > 0) clauses.push(`accepts ${inputs.slice(0, 8).join(', ')}`);
  if (requiresAuth) clauses.push('requires authentication');
  if (responses.length > 0) clauses.push(`responds with ${responses.slice(0, 5).join(', ')}`);

  return {
    text: clauses.join('; '),
    section: operation?.tags?.[0] ? `API > ${operation.tags[0]}` : `API > ${routePath}`,
    source: 'spec',
    confidence: 0.92,
  };
}

function parseGenericStructuredObject(doc) {
  if (!doc || typeof doc !== 'object') return [];
  const list = Array.isArray(doc.requirements)
    ? doc.requirements
    : Array.isArray(doc.scenarios)
      ? doc.scenarios
      : Array.isArray(doc)
        ? doc
        : null;

  if (!list) return [];
  const items = [];
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim()) {
      items.push({ text: entry.trim(), source: 'spec', confidence: 0.9 });
    } else if (entry && typeof entry === 'object') {
      const text = entry.text || entry.requirement || entry.title || entry.description || entry.summary;
      if (typeof text === 'string' && text.trim()) {
        items.push({
          text: text.trim(),
          ...(entry.section ? { section: String(entry.section).trim() } : {}),
          source: 'spec',
          confidence: Number(entry.confidence ?? 0.9),
        });
      }
    }
  }
  return items;
}

/**
 * Parse OpenAPI 3.x / Swagger 2.0 JSON or YAML specifications deterministically.
 * Falls back to structured requirement lists if present, or { structured: false }
 * so spec_normalizer can handle arbitrary JSON/YAML prose.
 * @param {string} rawText
 * @param {{ ext?: string }} [options]
 */
export function parseOpenApiOrStructured(rawText, options = {}) {
  const text = String(rawText || '').trim();
  if (!text) return { format: 'openapi', structured: true, items: [], isOpenApi: false };

  let doc;
  const ext = String(options.ext || '').toLowerCase();
  try {
    doc = ext === '.json' ? JSON.parse(text) : loadYaml(text);
  } catch {
    return { format: ext === '.json' ? 'json' : 'yaml', structured: false, items: [], isOpenApi: false };
  }

  const isOpenApi = Boolean(
    doc && typeof doc === 'object' && !Array.isArray(doc) && (doc.openapi || doc.swagger) && doc.paths,
  );

  if (isOpenApi) {
    const items = [];
    const baseInfo = doc.info?.title ? `${doc.info.title}` : null;
    for (const [routePath, pathItem] of Object.entries(doc.paths || {})) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
      for (const method of HTTP_METHODS) {
        const operation = pathItem[method];
        if (!operation || typeof operation !== 'object') continue;
        const item = formatOperationRequirement(doc, routePath, method, operation, pathParams);
        if (baseInfo && !item.section.includes(baseInfo)) {
          item.section = `${baseInfo} > ${item.section}`;
        }
        items.push(item);
      }
    }
    return { format: 'openapi', structured: items.length > 0, items, isOpenApi: true };
  }

  const genericItems = parseGenericStructuredObject(doc);
  if (genericItems.length > 0) {
    return {
      format: ext === '.json' ? 'json' : 'yaml',
      structured: true,
      items: genericItems,
      isOpenApi: false,
    };
  }

  return {
    format: ext === '.json' ? 'json' : 'yaml',
    structured: false,
    items: [],
    isOpenApi: false,
  };
}
