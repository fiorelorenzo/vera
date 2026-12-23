import type { TranslationKeys } from '~/hooks';
import { cleanMemoryText } from './text';

/** The tag prefixes the labels are grouped by, in the order they are shown; anything else is `other`. */
export const TAG_GROUPS = ['client', 'project', 'machine', 'role', 'other'] as const;
export type TagGroup = (typeof TAG_GROUPS)[number];

export const TAG_GROUP_KEY: Record<TagGroup, TranslationKeys> = {
  client: 'com_memory_tag_group_client',
  project: 'com_memory_tag_group_project',
  machine: 'com_memory_tag_group_machine',
  role: 'com_memory_tag_group_role',
  other: 'com_memory_tag_group_misc',
};

export const PROJECT_TAG = 'project:';

export function tagGroup(tag: string): TagGroup {
  const prefix = tag.split(':', 1)[0];
  return tag.includes(':') && (TAG_GROUPS as readonly string[]).includes(prefix)
    ? (prefix as TagGroup)
    : 'other';
}

/**
 * The chosen labels after a click on `tag`. The list asks for every chosen label at once and a memory has one client, machine or role, so a
 * second one of the same kind takes the first's place, as a project does; the labels of no kind add up.
 */
export function withLabel(chosen: string[], tag: string): string[] {
  if (chosen.includes(tag)) {
    return chosen.filter((one) => one !== tag);
  }
  const group = tagGroup(tag);
  return [...chosen.filter((one) => group === 'other' || tagGroup(one) !== group), tag];
}

/** The tag without the prefix its group already names. */
export const tagValue = (tag: string, group: TagGroup) => {
  if (group === 'other') {
    return cleanMemoryText(tag);
  }
  const value = cleanMemoryText(tag.slice(tag.indexOf(':') + 1));
  /** A client or project is a slug (`acme`, `home-base`): read as a name. A machine keeps the name it was given. */
  if (group === 'machine') {
    return value;
  }
  const words = value.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A tag as a row or card prints it: its group named, then the value read as a name; a tag outside the known groups stays as written. */
export const tagText = (tag: string, localize: (key: TranslationKeys) => string) => {
  const group = tagGroup(tag);
  return group === 'other'
    ? tagValue(tag, group)
    : `${localize(TAG_GROUP_KEY[group])}: ${tagValue(tag, group)}`;
};
