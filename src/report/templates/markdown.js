function escCell(val) {
  return String(val ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/**
 * Render a redacted Phage report object into Markdown.
 */
export function renderMarkdownReport(report) {
  const { run, summary, findings, requirementCoverage, tests, cost, screenshots } = report;
  const lines = [
    `# Phage QA Report`,
    '',
    `- **Run ID:** \`${run.id}\``,
    `- **Target URL:** ${run.url}`,
    `- **Mode:** \`${run.mode}\``,
    `- **Status:** \`${run.status}\``,
    `- **Pages visited:** ${summary.pagesVisited}`,
    `- **Tests:** ${summary.testsTotal} total (${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped, ${summary.heals} heals)`,
    `- **Findings:** ${summary.findingsTotal} (critical: ${summary.findingsBySeverity.critical}, major: ${summary.findingsBySeverity.major}, minor: ${summary.findingsBySeverity.minor}, info: ${summary.findingsBySeverity.info})`,
    `- **LLM usage:** ${cost.totalCalls} call(s), ${cost.totalTokens} tokens (cache hits: ${cost.cacheHits})`,
    '',
    '## Findings',
    '',
  ];

  if (findings.length === 0) {
    lines.push('No findings recorded.', '');
  } else {
    lines.push('| Severity | Kind | Title | Requirement | Page | Label |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const f of findings) {
      lines.push(
        `| ${escCell(f.severity)} | ${escCell(f.kind)} | ${escCell(f.title)} | ${escCell(f.requirementId || '-')} | ${escCell(f.pageUrl || '-')} | ${escCell(f.humanLabel || '-')} |`,
      );
    }
    lines.push('');
    for (const f of findings) {
      lines.push(`### [${f.severity.toUpperCase()}] ${f.title}`);
      lines.push(`- **Kind:** ${f.kind}${f.detector ? ` (${f.detector})` : ''}`);
      if (f.pageUrl) lines.push(`- **Page:** ${f.pageUrl}`);
      if (f.requirementId) lines.push(`- **Requirement:** ${f.requirementId}`);
      if (f.confidence !== null && f.confidence !== undefined) lines.push(`- **Confidence:** ${f.confidence}`);
      if (f.explanation) lines.push(`- **Explanation:** ${f.explanation}`);
      if (f.humanLabel) lines.push(`- **Human label:** ${f.humanLabel}${f.humanNote ? ` — ${f.humanNote}` : ''}`);
      lines.push('');
    }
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
        `| ${escCell(t.localId)} | ${escCell(t.title)} | ${escCell(t.requirementId || '-')} | ${escCell(t.category || '-')} | ${escCell(t.status)} | ${t.heals} | ${t.durationMs ?? '-'} | ${escCell(t.error || '-')} |`,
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
