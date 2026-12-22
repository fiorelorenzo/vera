/**
 * TENANT-ONLY: the tags of a project in the person's memory. What a project chat retains carries the project's own tag, set by the
 * memory gate from the head's call; `memoryTags` lists older ones that belong to it too (another name it had, a repository's).
 */
export const MAX_PROJECT_MEMORY_TAGS = 20;
const TAG = /^[a-z][a-z0-9_-]{0,31}:[a-z0-9][a-z0-9_.-]{0,63}$/;

/** `project:<slug of the name>`, or one made of the id for a name with no Latin letter or digit. */
export function projectMemoryTag(name: string, projectId: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return `project:${slug || projectId.slice(-8)}`;
}

/** The tags of a list that are tags, lower case, once each. */
export function cleanMemoryTags(tags: readonly string[]): string[] {
  const clean = tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => TAG.test(tag));
  return [...new Set(clean)].slice(0, MAX_PROJECT_MEMORY_TAGS);
}
