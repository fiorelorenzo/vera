import { useId, useMemo, useState } from 'react';
import { cn } from '~/utils';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cleanMemoryText } from './text';
import type { MemoryTag } from './types';

/** The tag prefixes the full list groups by, in the order it shows them; anything else is `other`. */
const GROUPS = ['client', 'project', 'machine', 'role', 'other'] as const;
type Group = (typeof GROUPS)[number];

const GROUP_LABEL_KEY: Record<Group, TranslationKeys> = {
  client: 'com_memory_tag_group_client',
  project: 'com_memory_tag_group_project',
  machine: 'com_memory_tag_group_machine',
  role: 'com_memory_tag_group_role',
  other: 'com_memory_tag_group_misc',
};

/** Chips shown before "Altri tag": the ones most memories carry, with every chosen one kept in sight. */
export const TAG_CHIPS_SHOWN = 6;
/** A list this long gets a field that narrows it. */
const SEARCH_FROM = 24;

function groupOf(tag: string): Group {
  const prefix = tag.split(':', 1)[0];
  return tag.includes(':') && (GROUPS as readonly string[]).includes(prefix)
    ? (prefix as Group)
    : 'other';
}

/** The value a chip shows: the tag without the prefix its group already names. */
const labelOf = (tag: string, group: Group) => {
  if (group === 'other') {
    return cleanMemoryText(tag);
  }
  const value = cleanMemoryText(tag.slice(tag.indexOf(':') + 1));
  /** A client or project is a slug (`sencare`, `rebase-hub`): read as a name. A machine keeps the name it was given. */
  if (group === 'machine') {
    return value;
  }
  const words = value.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A tag as a row or card prints it: its group named, then the value read as a name; a tag outside the known groups stays as written. */
export const tagText = (tag: string, localize: (key: TranslationKeys) => string) => {
  const group = groupOf(tag);
  return group === 'other'
    ? labelOf(tag, group)
    : `${localize(GROUP_LABEL_KEY[group])}: ${labelOf(tag, group)}`;
};

function Chip({
  tag,
  count,
  on,
  onToggle,
  full = false,
}: {
  tag: string;
  count: number;
  on: boolean;
  onToggle: (tag: string) => void;
  /** Two tags of the archive would read the same without their prefix (`client:acme`, `project:acme`): show the whole tag. */
  full?: boolean;
}) {
  const localize = useLocalize();
  const group = groupOf(tag);
  return (
    <button
      type="button"
      aria-pressed={on}
      title={cleanMemoryText(tag)}
      data-testid="memory-tag-chip"
      onClick={() => onToggle(tag)}
      className={cn(
        'text-text-primary duration-motion-fast inline-flex h-9 max-w-full items-center gap-1.5 rounded-lg border px-3 text-sm transition-colors',
        'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
        on
          ? 'border-border-heavy bg-surface-active-alt'
          : 'border-border-medium bg-presentation hover:bg-surface-hover',
      )}
    >
      <span className="truncate">
        {full && group !== 'other'
          ? `${localize(GROUP_LABEL_KEY[group])}: ${labelOf(tag, group)}`
          : labelOf(tag, group)}
      </span>
      <span className="text-text-secondary text-xs font-semibold tabular-nums">{count}</span>
    </button>
  );
}

/**
 * The tag filter: the most used tags (and every chosen one) as chips that wrap onto as many lines as they need, and an "Altri tag" control that
 * opens the rest, grouped client / project / role, with a field to narrow a long list. No tag is dropped: a bank with thousands of them is
 * reached through the field. A chosen chip narrows the list to memories carrying any chosen tag.
 */
export function TagChips({
  tags,
  selected,
  onToggle,
}: {
  tags: MemoryTag[];
  selected: string[];
  onToggle: (tag: string) => void;
}) {
  const localize = useLocalize();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const { shown, rest } = useMemo(() => {
    const chosen = tags.filter((one) => selected.includes(one.tag));
    const others = tags.filter((one) => !selected.includes(one.tag));
    const room = Math.max(0, TAG_CHIPS_SHOWN - chosen.length);
    return { shown: [...chosen, ...others.slice(0, room)], rest: others.slice(room) };
  }, [tags, selected]);
  const ambiguous = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const { tag } of tags) {
      const label = labelOf(tag, groupOf(tag));
      (seen.has(label) ? twice : seen).add(label);
    }
    return twice;
  }, [tags]);
  if (tags.length === 0) {
    return null;
  }
  const needle = filter.trim().toLowerCase();
  const inPanel =
    needle === '' ? rest : rest.filter((one) => one.tag.toLowerCase().includes(needle));
  const grouped = GROUPS.map((group) => ({
    group,
    tags: inPanel.filter((one) => groupOf(one.tag) === group),
  })).filter((entry) => entry.tags.length > 0);
  return (
    <div data-testid="memory-tags" className="flex flex-col gap-2">
      <div
        role="group"
        aria-label={localize('com_memory_tag_filter_label')}
        data-testid="memory-tag-row"
        className="flex flex-wrap items-center gap-2"
      >
        {shown.map(({ tag, count }) => (
          <Chip
            key={tag}
            tag={tag}
            count={count}
            on={selected.includes(tag)}
            onToggle={onToggle}
            full={ambiguous.has(labelOf(tag, groupOf(tag)))}
          />
        ))}
        {rest.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            data-testid="memory-tags-more"
            onClick={() => setOpen((now) => !now)}
            className={cn(
              'text-text-primary duration-motion-fast hover:bg-surface-hover inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors',
              'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
            )}
          >
            {localize('com_memory_tags_more')}
            <span className="text-text-secondary text-xs font-semibold tabular-nums">
              {rest.length}
            </span>
          </button>
        ) : null}
      </div>
      {open && rest.length > 0 ? (
        <div
          id={panelId}
          data-testid="memory-tags-panel"
          className="border-border-light bg-surface-secondary flex max-h-72 flex-col gap-3 overflow-y-auto rounded-xl border p-3"
        >
          {rest.length >= SEARCH_FROM ? (
            <input
              type="search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder={localize('com_memory_tags_search')}
              aria-label={localize('com_memory_tags_search')}
              data-testid="memory-tags-search"
              maxLength={60}
              className="border-border-medium bg-presentation text-text-primary focus-visible:ring-text-primary h-11 w-full rounded-lg border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none"
            />
          ) : null}
          {grouped.length === 0 ? (
            <p className="text-text-secondary text-sm">{localize('com_memory_tags_none')}</p>
          ) : (
            grouped.map(({ group, tags: inGroup }) => (
              <div
                key={group}
                role="group"
                aria-label={localize(GROUP_LABEL_KEY[group])}
                className="flex flex-col gap-1.5"
              >
                <span className="text-text-secondary text-xs font-semibold">
                  {localize(GROUP_LABEL_KEY[group])}
                </span>
                <div className="flex flex-wrap gap-2">
                  {inGroup.map(({ tag, count }) => (
                    <Chip key={tag} tag={tag} count={count} on={false} onToggle={onToggle} />
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
