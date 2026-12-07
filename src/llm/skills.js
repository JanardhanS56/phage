import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SKILLS_DIR = path.resolve(__dirname, '../../skills');

/** @type {Map<string, Array<{ name: string, version: string, description: string, when: string, body: string, file: string }>>} */
const skillsCache = new Map();

function parseFrontmatter(content, filename) {
  const match = String(content).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Skill file ${filename} is missing YAML frontmatter`);
  }

  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = trimmed.indexOf(':');
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    meta[key] = val;
  }

  return {
    name: meta.name || path.basename(filename, '.md'),
    version: String(meta.version || '1'),
    description: meta.description || '',
    when: meta.when || '',
    body: match[2].trim(),
    file: filename,
  };
}

/**
 * Load all skills/*.md files and parse their frontmatter.
 * @param {string} [skillsDir]
 */
export function loadSkills(skillsDir = DEFAULT_SKILLS_DIR) {
  const resolved = path.resolve(skillsDir);
  if (skillsCache.has(resolved)) {
    return skillsCache.get(resolved);
  }
  if (!fs.existsSync(resolved)) {
    return [];
  }

  const files = fs
    .readdirSync(resolved)
    .filter((f) => f.endsWith('.md'))
    .sort();

  const loaded = files.map((file) => {
    const raw = fs.readFileSync(path.join(resolved, file), 'utf8');
    return parseFrontmatter(raw, file);
  });

  skillsCache.set(resolved, loaded);
  return loaded;
}

/**
 * Clear cached skill definitions (for tests).
 */
export function resetSkillsCache() {
  skillsCache.clear();
}

function buildContextText(context) {
  const parts = [context.text, context.ariaSnapshot, context.url];
  if (Array.isArray(context.requirements)) {
    parts.push(
      context.requirements
        .map((r) => (typeof r === 'string' ? r : `${r?.title || ''} ${r?.text || ''} ${r?.description || ''}`))
        .join(' '),
    );
  }
  if (Array.isArray(context.features)) {
    parts.push(context.features.join(' '));
  }
  return parts.filter(Boolean).join(' ');
}

function shouldLoadSkill(skill, context, combinedText) {
  const include = new Set(context.include || []);
  if (include.has(skill.name)) return true;

  const role = context.role || '';
  switch (skill.name) {
    case 'assertion-writing':
      return role === 'planner';
    case 'triage-guide':
      return role === 'triage';
    case 'form-testing':
      return Boolean(
        context.hasForm ||
          Number(context.inputCount) >= 2 ||
          (Array.isArray(context.forms) && context.forms.length > 0),
      );
    case 'login-flow':
      return Boolean(
        context.hasPasswordField ||
          context.hasLogin ||
          context.loginRedirect ||
          context.statusCode === 401 ||
          context.statusCode === 403 ||
          /\/(login|signin|sign-in|auth)\b/i.test(String(context.url || '')),
      );
    case 'negative-testing':
      return Boolean(
        context.hasRulesOrValidation ||
          context.hasValidation ||
          (role === 'planner' &&
            /\b(must|should|max|min|limit|require|valid|permission|role|auth|reject|forbid|invalid)\b/i.test(
              combinedText,
            )),
      );
    case 'persistence-testing':
      return Boolean(
        context.hasClientState ||
          /\b(cart|order|profile|settings|todo|saved|wishlist|theme|dark\s*mode|language|locale|localstorage)\b/i.test(
            combinedText,
          ),
      );
    case 'spa-navigation':
      return Boolean(
        context.isSpa ||
          context.asyncNavigation ||
          /\b(spa|single.?page|async|spinner|skeleton|modal|dialog|infinite)\b/i.test(combinedText),
      );
    default:
      return false;
  }
}

/**
 * Return only the skills relevant to the given role and page/spec context.
 * @param {Record<string, any>} [context]
 * @param {ReturnType<typeof loadSkills>} [skills]
 */
export function selectSkills(context = {}, skills = loadSkills()) {
  const combinedText = buildContextText(context);
  return skills.filter((skill) => shouldLoadSkill(skill, context, combinedText));
}

/**
 * Format selected skills concisely for system prompt injection.
 * @param {Array<{ name: string, version: string, body: string }>} skills
 * @returns {string}
 */
export function formatSkillsForPrompt(skills = []) {
  if (!skills || skills.length === 0) return '';
  return [
    'Loaded QA skills (follow these rules):',
    ...skills.map((s) => `### ${s.name} (v${s.version})\n${s.body}`),
  ].join('\n\n');
}

/**
 * Produce compact metadata [{ name, version }] for llm_calls.skills.
 * @param {Array<{ name: string, version: string }>} skills
 */
export function summarizeSkills(skills = []) {
  return (skills || []).map((s) => ({ name: s.name, version: String(s.version) }));
}
