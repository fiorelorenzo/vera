import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { cleanMemoryText } from './text';
import { PROJECT_TAG, TAG_GROUPS, TAG_GROUP_KEY, tagGroup, tagValue } from './tags';
import type { MemoryTag } from './types';
import { ColumnRow } from './ColumnRow';

/** A list this long gets a field that narrows it. */
const SEARCH_FROM = 24;

/**
 * The tags that are not projects (client, machine, role and the rest), folded away under the projects: the chosen ones stay in sight, and
 * opening it lists every one, grouped, with a field to narrow a long list. No tag is dropped.
 */
export function OtherLabels({
  tags,
  selected,
  onToggle,
  note,
}: {
  tags: MemoryTag[];
  selected: string[];
  onToggle: (tag: string) => void;
  /** What choosing one does where it cannot narrow the view on show. */
  note?: string;
}) {
  const localize = useLocalize();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const labels = tags.filter((one) => !one.tag.startsWith(PROJECT_TAG));
  if (labels.length === 0) {
    return null;
  }
  const needle = filter.trim().toLowerCase();
  let listed = labels.filter((one) => selected.includes(one.tag));
  if (open) {
    listed =
      needle === '' ? labels : labels.filter((one) => one.tag.toLowerCase().includes(needle));
  }
  const groups = TAG_GROUPS.map((group) => ({
    group,
    tags: listed.filter((one) => tagGroup(one.tag) === group),
  })).filter((entry) => entry.tags.length > 0);
  return (
    <section
      data-testid="memory-labels"
      className="border-border-light flex max-h-[45%] min-h-0 shrink-0 flex-col border-t p-2"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        data-testid="memory-labels-toggle"
        onClick={() => setOpen((now) => !now)}
        className="text-text-primary duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset lg:min-h-9"
      >
        <ChevronRight
          className={cn('size-4 shrink-0 motion-safe:transition-transform', open && 'rotate-90')}
          aria-hidden="true"
        />
        {localize('com_memory_other_labels')}
        {selected.length > 0 ? (
          <span className="text-text-secondary ml-auto text-xs tabular-nums">
            {selected.length}
          </span>
        ) : null}
      </button>
      {note && (open || selected.length > 0) ? (
        <p className="text-text-secondary shrink-0 px-2 py-1 text-xs">{note}</p>
      ) : null}
      <div id={listId} className="min-h-0 overflow-y-auto">
        {open && labels.length >= SEARCH_FROM ? (
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={localize('com_memory_tags_search')}
            aria-label={localize('com_memory_tags_search')}
            data-testid="memory-labels-search"
            maxLength={60}
            className="border-border-medium bg-surface-primary text-text-primary focus-visible:ring-text-primary my-1 h-11 w-full rounded-lg border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none lg:h-9"
          />
        ) : null}
        {open && listed.length === 0 ? (
          <p className="text-text-secondary px-2 py-1 text-sm">
            {localize('com_memory_tags_none')}
          </p>
        ) : null}
        {groups.map(({ group, tags: inGroup }) => (
          <div key={group} role="group" aria-label={localize(TAG_GROUP_KEY[group])}>
            <p className="text-text-secondary px-2 pt-2 pb-0.5 text-xs font-semibold">
              {localize(TAG_GROUP_KEY[group])}
            </p>
            {inGroup.map(({ tag, count }) => (
              <ColumnRow
                key={tag}
                testId="memory-label"
                title={cleanMemoryText(tag)}
                name={tagValue(tag, group)}
                count={count}
                on={selected.includes(tag)}
                onClick={() => onToggle(tag)}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
