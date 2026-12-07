import readXlsxFile from 'read-excel-file/node';

const HEADER_ALIASES = {
  id: ['id', 'req_id', 'req id', 'tc_id', 'tc id', 'test id', 'case id'],
  title: ['title', 'name', 'test', 'test case', 'scenario', 'feature'],
  requirement: ['requirement', 'description', 'summary', 'spec', 'behavior', 'behaviour'],
  steps: ['steps', 'action', 'actions', 'procedure', 'input'],
  expected: ['expected', 'expected result', 'expected_result', 'outcome', 'assertion', 'verify'],
  section: ['section', 'module', 'category', 'area', 'page', 'group'],
  precondition: ['precondition', 'preconditions', 'given', 'setup'],
};

/**
 * Parse RFC-4180 CSV text into a 2D array of trimmed strings.
 * @param {string} rawText
 * @returns {string[][]}
 */
export function parseCsvRows(rawText) {
  const input = String(rawText || '').replace(/^\uFEFF/, '');
  if (!input.trim()) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function mapHeaders(headerRow) {
  const mapping = {};
  headerRow.forEach((cell, idx) => {
    const norm = String(cell ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
    for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
      if (mapping[role] === undefined && aliases.includes(norm)) {
        mapping[role] = idx;
      }
    }
  });
  return mapping;
}

function rowsToItems(rows, sheetName = null) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const normalizedRows = rows
    .map((r) => (Array.isArray(r) ? r.map((c) => (c === null || c === undefined ? '' : String(c).trim())) : []))
    .filter((r) => r.some((c) => c.length > 0));

  if (normalizedRows.length === 0) return [];

  const headerMap = mapHeaders(normalizedRows[0]);
  const hasKnownHeader =
    headerMap.requirement !== undefined ||
    headerMap.title !== undefined ||
    headerMap.expected !== undefined ||
    headerMap.steps !== undefined;

  const dataRows = hasKnownHeader ? normalizedRows.slice(1) : normalizedRows;
  const headers = hasKnownHeader ? normalizedRows[0] : [];
  const items = [];

  for (const row of dataRows) {
    if (!hasKnownHeader) {
      const joined = row.filter(Boolean).join(' — ').trim();
      if (joined.length >= 4) {
        items.push({
          text: joined,
          ...(sheetName ? { section: sheetName } : {}),
          source: 'spec',
          confidence: 0.9,
        });
      }
      continue;
    }

    const pick = (key) => (headerMap[key] !== undefined ? String(row[headerMap[key]] || '').trim() : '');
    const idTag = pick('id');
    const title = pick('title');
    const req = pick('requirement');
    const pre = pick('precondition');
    const steps = pick('steps');
    const expected = pick('expected');
    const rowSection = pick('section');

    const parts = [];
    if (title && req && title.toLowerCase() !== req.toLowerCase()) {
      parts.push(`${title}: ${req}`);
    } else if (title || req) {
      parts.push(req || title);
    }
    if (pre) parts.push(`Given ${pre}`);
    if (steps) parts.push(`Steps: ${steps}`);
    if (expected) parts.push(`Expected: ${expected}`);

    // Include any unmapped non-empty columns if core fields were sparse
    if (parts.length === 0) {
      headers.forEach((h, i) => {
        if (row[i]) parts.push(h ? `${h}: ${row[i]}` : row[i]);
      });
    }

    const coreText = parts.join('; ').trim();
    if (!coreText) continue;

    const section = [sheetName, rowSection].filter(Boolean).join(' > ') || undefined;
    items.push({
      text: idTag ? `[${idTag}] ${coreText}` : coreText,
      ...(section ? { section } : {}),
      source: 'spec',
      confidence: 0.92,
    });
  }

  return items;
}

/**
 * Parse a .csv test sheet deterministically.
 * @param {string} rawText
 */
export function parseCsv(rawText) {
  const rows = parseCsvRows(rawText);
  const items = rowsToItems(rows);
  return {
    format: 'csv',
    rawText: String(rawText || '').trim(),
    structured: items.length > 0,
    items,
  };
}

/**
 * Parse an .xlsx workbook buffer deterministically across all sheets.
 * @param {Buffer} buffer
 */
export async function parseXlsx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { format: 'xlsx', rawText: '', structured: true, items: [] };
  }

  const sheets = await readXlsxFile(buffer);
  const items = [];
  const rawSections = [];
  const multiSheet = sheets.length > 1;

  for (const sheet of sheets) {
    const sheetName = multiSheet ? sheet.sheet : null;
    const sheetItems = rowsToItems(sheet.data, sheetName);
    items.push(...sheetItems);

    const sheetLines = (sheet.data || [])
      .map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c).trim())).join(', '))
      .filter((line) => line.replace(/,/g, '').trim().length > 0);
    if (sheetLines.length > 0) {
      rawSections.push(`[Sheet: ${sheet.sheet}]\n${sheetLines.join('\n')}`);
    }
  }

  return {
    format: 'xlsx',
    rawText: rawSections.join('\n\n'),
    structured: items.length > 0,
    items,
  };
}
