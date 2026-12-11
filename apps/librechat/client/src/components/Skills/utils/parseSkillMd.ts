import { parseFrontmatter } from './frontmatter';

export interface ParsedSkillMd {
  name: string;
  description: string;
}

/**
 * Parses a SKILL.md file's YAML frontmatter into structured fields.
 * Delegates to the shared `parseFrontmatter` utility and maps the
 * generic fields to the typed `ParsedSkillMd` shape.
 */
export function parseSkillMd(raw: string): ParsedSkillMd {
  const { fields } = parseFrontmatter(raw);
  const result: ParsedSkillMd = { name: '', description: '' };

  for (const { key, value } of fields) {
    const lower = key.toLowerCase();
    if (lower === 'name') {
      result.name = value;
    } else if (lower === 'description') {
      result.description = value;
    }
  }

  return result;
}
