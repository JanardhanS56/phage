import { categorizeFindings } from '../build.js';

function escCell(val) {
  return String(val ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function summarizeExplanation(text, maxChars = 420) {
  const withoutCallLog = String(text ?? '').split(/\r?\nCall log:/i)[0];
  const compactLines = withoutCallLog
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^at\s+/i.test(l));
  const joined = compactLines.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1)}…`;
}

/**
 * Render a redacted Phage report object into owner-friendly Markdown.
 */
export function renderMarkdownReport(report) {
  const { run, summary, findings, requirementCoverage, tests, cost, screenshots } = report;
  const { bugs, accessibility, diagnostics } = categorizeFindings(findings);
  const lines = [
    `# Phage QA Report`,
    '',
    `- **Run ID:** \`${run.id}\``,
    `- **Target URL:** ${run.url}`,
    `- **Mode:** \`${run.mode}\``,
    `- **Status:** \`${run.status}\``,
    `- **Pages visited:** ${summary.pagesVisited}`,
    `- **Tests:** ${summary.testsTotal} total (${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped, ${summary.heals} heals)`,
    `- **Website bugs:** ${bugs.length} | **Accessibility issues:** ${accessibility.length} | **Test/env diagnostics:** ${diagnostics.length}`,
    `- **LLM usage:** ${cost.totalCalls} call(s), ${cost.totalTokens} tokens (cache hits: ${cost.cacheHits})`,
    '',
    '## Website Bugs',
    '',
  ];

  if (bugs.length === 0) {
    lines.push('No website bugs detected.', '');
  } else {
    for (const f of bugs) {
      lines.push(`### [${String(f.severity || 'minor').toUpperCase()}] ${f.title}`);
      lines.push(`- **Type:** ${f.kind}${f.detector ? ` (${f.detector})` : ''}`);
      if (f.pageUrl) lines.push(`- **Page:** ${f.pageUrl}`);
      if (f.requirementId) lines.push(`- **Requirement:** ${f.requirementId}`);
      if (f.explanation) lines.push(`- **Details:** ${summarizeExplanation(f.explanation)}`);
      if (f.humanLabel) lines.push(`- **Human label:** ${f.humanLabel}${f.humanNote ? ` — ${f.humanNote}` : ''}`);
      lines.push('');
    }
  }

  lines.push('## Accessibility Issues', '');
  if (accessibility.length === 0) {
    lines.push('No serious or critical accessibility violations detected.', '');
  } else {
    lines.push('| Severity | Issue | Page | Details |');
    lines.push('| --- | --- | --- | --- |');
    for (const f of accessibility) {
      lines.push(
        `| ${escCell(f.severity)} | ${escCell(f.title)} | ${escCell(f.pageUrl || '-')} | ${escCell(summarizeExplanation(f.explanation, 220))} |`,
      );
    }
    lines.push('');
  }

  if (diagnostics.length > 0) {
    lines.push('## Test & Agent Diagnostics (Non-Website Issues)', '');
    lines.push('| Kind | Title | Req | Page | Details |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of diagnostics) {
      lines.push(
        `| ${escCell(f.kind)}${f.detector ? ` (${escCell(f.detector)})` : ''} | ${escCell(f.title)} | ${escCell(f.requirementId || '-')} | ${escCell(f.pageUrl || '-')} | ${escCell(summarizeExplanation(f.explanation, 200))} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Requirement Coverage', '');
  if (requirementCoverage.length === 0) {
    lines.push('No requirements recorded.', '');
  } else {
    lines.push('| ID | Source | Status | Tests | Passed | Failed | Findings | Requirement |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of requirementCoverage) {
      lines.push(
        `| ${escCell(r.id)} | ${escCell(r.source)} | ${escCell(r.status)} | ${r.testCount} | ${r.passed} | ${r.failed} | ${r.findingsCount} | ${escCell(r.text)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Test Results', '');
  if (tests.length === 0) {
    lines.push('No test cases executed.', '');
  } else {
    lines.push('| ID | Title | Req | Category | Status | Heals | Duration (ms) | Error |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const t of tests) {
      lines.push(
        `| ${escCell(t.localId)} | ${escCell(t.title)} | ${escCell(t.requirementId || '-')} | ${escCell(t.category || '-')} | ${escCell(t.status)} | ${t.heals} | ${t.durationMs ?? '-'} | ${escCell(summarizeExplanation(t.error || '-', 180) || '-')} |`,
      );
    }
    lines.push('');
  }

  if (screenshots.length > 0) {
    lines.push('## Evidence Screenshots', '');
    for (const s of screenshots) {
      lines.push(`- \`${s.path}\` (${s.bytes ?? 0} bytes)`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
