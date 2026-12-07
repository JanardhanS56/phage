const STORY_LINE_RE =
  /^(?:[-*]\s+|\d+\.\s+)?As\s+(?:a|an)\s+([^,]+),\s*I\s+want\s+(.+?)(?:\s+so\s+that\s+(.+))?$/i;

/**
 * Detect whether text contains user stories ("As a <role>, I want <goal>...").
 * @param {string} text
 * @returns {boolean}
 */
export function isUserStories(text) {
  return String(text || '')
    .split(/\r?\n/)
    .some((line) => STORY_LINE_RE.test(line.trim()));
}

/**
 * Parse user stories and their acceptance criteria without an LLM.
 * @param {string} rawText
 */
export function parseUserStories(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  let currentSection = 'User Stories';
  let currentStory = null;
  const stories = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      currentSection = heading[1].trim();
      continue;
    }

    const storyMatch = line.match(STORY_LINE_RE);
    if (storyMatch) {
      currentStory = {
        role: storyMatch[1].trim(),
        want: storyMatch[2].trim().replace(/[.;]+$/, ''),
        benefit: storyMatch[3] ? storyMatch[3].trim().replace(/[.;]+$/, '') : '',
        section: currentSection,
        criteria: [],
      };
      stories.push(currentStory);
      continue;
    }

    if (/^acceptance\s+criteria\s*:?$/i.test(line) || /^ac\s*:?$/i.test(line)) {
      continue;
    }

    const bullet = line.match(/^(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s*)?(.+)$/);
    if (bullet && currentStory) {
      currentStory.criteria.push(bullet[1].trim());
    }
  }

  const requirements = [];
  for (const story of stories) {
    const base = story.benefit
      ? `As ${story.role}, ${story.want} (so that ${story.benefit})`
      : `As ${story.role}, ${story.want}`;
    if (story.criteria.length === 0) {
      requirements.push({
        text: base,
        section: story.section,
        source: 'spec',
        confidence: 0.9,
      });
    } else {
      for (const ac of story.criteria) {
        requirements.push({
          text: `${base} — ${ac}`,
          section: story.section,
          source: 'spec',
          confidence: 0.92,
        });
      }
    }
  }

  return requirements;
}
