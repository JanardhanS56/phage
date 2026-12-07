/**
 * Detect whether text looks like a Gherkin .feature specification.
 * @param {string} text
 * @returns {boolean}
 */
export function isGherkin(text) {
  const s = String(text || '');
  return /^\s*Feature:/im.test(s) && /^\s*Scenario(?:\s+Outline)?:/im.test(s);
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function substituteParams(text, row) {
  let out = text;
  for (const [k, v] of Object.entries(row)) {
    out = out.replaceAll(`<${k}>`, v);
  }
  return out;
}

/**
 * Parse Gherkin .feature text deterministically into normalized requirement drafts.
 * @param {string} rawText
 */
export function parseGherkin(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  let featureName = '';
  let ruleName = '';
  let inBackground = false;
  const backgroundSteps = [];
  const scenarios = [];
  let current = null;
  let inExamples = false;
  let exampleHeaders = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;

    if (/^Feature:/i.test(line)) {
      featureName = line.replace(/^Feature:\s*/i, '').trim();
      inBackground = false;
      inExamples = false;
      continue;
    }
    if (/^Rule:/i.test(line)) {
      ruleName = line.replace(/^Rule:\s*/i, '').trim();
      inBackground = false;
      inExamples = false;
      continue;
    }
    if (/^Background:/i.test(line)) {
      inBackground = true;
      inExamples = false;
      current = null;
      continue;
    }
    if (/^Scenario(?:\s+Outline)?:/i.test(line)) {
      inBackground = false;
      inExamples = false;
      exampleHeaders = null;
      const title = line.replace(/^Scenario(?:\s+Outline)?:\s*/i, '').trim();
      current = {
        title,
        section: [featureName, ruleName].filter(Boolean).join(' > ') || 'Feature',
        steps: [...backgroundSteps],
        examples: [],
      };
      scenarios.push(current);
      continue;
    }
    if (/^Examples:/i.test(line)) {
      inExamples = true;
      exampleHeaders = null;
      continue;
    }
    if (inExamples && line.startsWith('|') && current) {
      const cells = parseTableRow(line);
      if (!exampleHeaders) {
        exampleHeaders = cells;
      } else {
        const row = {};
        exampleHeaders.forEach((h, idx) => {
          row[h] = cells[idx] ?? '';
        });
        current.examples.push(row);
      }
      continue;
    }
    if (/^(Given|When|Then|And|But)\b/i.test(line)) {
      inExamples = false;
      if (inBackground) {
        backgroundSteps.push(line);
      } else if (current) {
        current.steps.push(line);
      }
    }
  }

  const requirements = [];
  for (const sc of scenarios) {
    if (sc.examples.length > 0) {
      for (const row of sc.examples.slice(0, 25)) {
        const expandedSteps = sc.steps.map((s) => substituteParams(s, row)).join('; ');
        const text = sc.title ? `${sc.title}: ${expandedSteps}` : expandedSteps;
        requirements.push({
          text: text.trim(),
          section: sc.section,
          source: 'spec',
          confidence: 0.95,
        });
      }
    } else if (sc.steps.length > 0 || sc.title) {
      const stepText = sc.steps.join('; ');
      const text = sc.title && stepText ? `${sc.title}: ${stepText}` : sc.title || stepText;
      requirements.push({
        text: text.trim(),
        section: sc.section,
        source: 'spec',
        confidence: 0.95,
      });
    }
  }

  return requirements;
}
