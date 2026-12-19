import { useEffect, useId, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import { Input } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';
import { cleanMemoryText } from '../MemoryBrowser/text';
import { MIN_SEARCH_CHARS, useMapSearch } from './useMemoryMap';
import { counted } from './words';
import { themeLabel } from './types';
import type { SearchAnswer } from './types';

const DEBOUNCE_MS = 250;

/** Where a result takes the map: a theme, an entity inside its theme, or a memory inside its entity and theme. */
export type FlyTarget =
  | { kind: 'theme'; theme: { id: string; name: string } }
  | {
      kind: 'entity';
      theme: { id: string; name: string } | null;
      entity: { id: string; name: string };
    }
  | {
      kind: 'memory';
      memoryId: string;
      theme: { id: string; name: string } | null;
      entity: { id: string; name: string } | null;
    };

type Option = {
  id: string;
  group: 'themes' | 'entities' | 'memories';
  title: string;
  hint: string;
  target: FlyTarget;
};

function optionsOf(
  answer: SearchAnswer | undefined,
  hint: {
    theme: (n: number) => string;
    entity: (n: number, theme: string | null) => string;
    memory: (theme: string | null) => string;
    other: string;
  },
): Option[] {
  if (answer == null) return [];
  return [
    ...answer.themes.map(
      (theme): Option => ({
        id: `theme-${theme.id}`,
        group: 'themes',
        title: themeLabel(theme.name, hint.other),
        hint: hint.theme(theme.memories),
        target: { kind: 'theme', theme },
      }),
    ),
    ...answer.entities.map(
      (entity): Option => ({
        id: `entity-${entity.id}`,
        group: 'entities',
        title: entity.name,
        hint: hint.entity(
          entity.mentions,
          entity.theme ? themeLabel(entity.theme.name, hint.other) : null,
        ),
        target: {
          kind: 'entity',
          theme: entity.theme,
          entity: { id: entity.id, name: entity.name },
        },
      }),
    ),
    ...answer.memories.map(
      (memory): Option => ({
        id: `memory-${memory.id}`,
        group: 'memories',
        title: cleanMemoryText(memory.text),
        hint: hint.memory(memory.theme ? themeLabel(memory.theme.name, hint.other) : null),
        target: { kind: 'memory', memoryId: memory.id, theme: memory.theme, entity: memory.entity },
      }),
    ),
  ];
}

const GROUP_KEY = {
  themes: 'com_memory_map_group_themes',
  entities: 'com_memory_map_group_entities',
  memories: 'com_memory_map_group_memories',
} as const;

/**
 * The search of the map (the sheet's "la ricerca vola a un punto"): what is typed finds themes, entities and memories, and a pick, or Enter for the
 * first, sends the map there at the level that shows it. A combobox: the arrows walk the results, Escape closes them.
 */
export default function MapSearch({
  value,
  onChange,
  onPick,
}: {
  value: string;
  onChange: (value: string) => void;
  onPick: (target: FlyTarget) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const listId = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(value.trim()), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [value]);

  const search = useMapSearch(q);
  const options = useMemo(
    () =>
      optionsOf(search.data, {
        theme: (n) => counted(localize, 'com_memory_map_memories', n, lang),
        entity: (n, theme) =>
          [theme, counted(localize, 'com_memory_map_memories', n, lang)].filter(Boolean).join(', '),
        memory: (theme) => theme ?? localize('com_memory_map_no_theme'),
        other: localize('com_memory_map_other_theme'),
      }),
    [search.data, localize, lang],
  );
  const shown = open && q.length >= MIN_SEARCH_CHARS && value.trim() === q;

  /** A new set of results starts on its first; the same set (drawn again) keeps where the arrows are. */
  const resultIds = options.map((option) => option.id).join('|');
  useEffect(() => setActive(0), [resultIds]);

  const pick = (option: Option) => {
    onPick(option.target);
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (options.length === 0) return;
      event.preventDefault();
      setOpen(true);
      setActive(
        (now) => (now + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length,
      );
    } else if (event.key === 'Enter' && shown && options.length > 0) {
      event.preventDefault();
      pick(options[active] ?? options[0]);
    } else if (event.key === 'Escape' && open) {
      event.stopPropagation();
      setOpen(false);
    }
  };

  let lastGroup = '';
  return (
    <div className="relative min-w-0">
      <label className="relative block min-w-0">
        <span className="sr-only">{localize('com_memory_map_search')}</span>
        <Search
          className="text-text-tertiary pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
          aria-hidden="true"
        />
        <Input
          type="search"
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            shown && options[active] ? `${listId}-${options[active].id}` : undefined
          }
          data-testid="memory-map-search"
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={onKeyDown}
          placeholder={localize('com_memory_map_search')}
          maxLength={100}
          className="bg-surface-secondary h-11 rounded-xl pl-10"
        />
      </label>
      {shown ? (
        <div
          id={listId}
          role="listbox"
          aria-label={localize('com_memory_map_search_results')}
          data-testid="memory-map-results"
          className="border-border-medium bg-surface-primary absolute top-12 right-0 left-0 z-20 max-h-96 overflow-y-auto rounded-xl border p-1"
        >
          {options.length === 0 && !search.isFetching ? (
            <p className="text-text-secondary px-3 py-3 text-sm" role="presentation">
              {localize('com_memory_map_search_none')}
            </p>
          ) : null}
          {options.map((option, at) => {
            const heading = option.group !== lastGroup;
            lastGroup = option.group;
            return (
              <div key={option.id} role="presentation">
                {heading ? (
                  <p
                    role="presentation"
                    className="text-text-secondary px-3 pt-2 pb-1 text-xs font-semibold"
                  >
                    {localize(GROUP_KEY[option.group])}
                  </p>
                ) : null}
                <div
                  id={`${listId}-${option.id}`}
                  role="option"
                  aria-selected={at === active}
                  tabIndex={-1}
                  data-testid="memory-map-result"
                  data-kind={option.group}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(option)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') pick(option);
                  }}
                  className={cn(
                    'flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-3 py-1.5',
                    at === active ? 'bg-surface-active-alt' : 'hover:bg-surface-hover',
                  )}
                >
                  <span dir="auto" className="text-text-primary line-clamp-2 text-sm break-words">
                    {option.title}
                  </span>
                  <span className="text-text-secondary text-xs">{option.hint}</span>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
