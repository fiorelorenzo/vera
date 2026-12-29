import useIsPerson from '~/utils/person';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { PanelLeftClose } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { useLocalize } from '~/hooks';
import { formatNumber } from '~/utils';
import store from '~/store';
import { useMapLayout } from '../MemoryMap/useMemoryMap';
import { projectColour } from '../MemoryMap/colours';
import type { Layout } from '../MemoryMap/payload';
import { counted } from '../MemoryMap/words';
import { Swatch } from '../MemoryMap/Swatch';
import { TYPE_LABEL_KEY } from './MemoryCards';
import { OtherLabels } from './OtherLabels';
import { ColumnRow, ROW_BOX } from './ColumnRow';
import { PROJECT_TAG } from './tags';
import { cleanMemoryText } from './text';
import { MEMORY_TYPES, MEMORY_WINDOWS, WINDOW_KEY } from './types';
import type { MemoryArchive, MemoryTag, MemoryType, MemoryWindow } from './types';

type ProjectLine = { name: string; count: number; colour: string | null };

/**
 * The projects the column lists, most memories first: from the map's layout when it is there, which also gives each its colour on the map,
 * else from the `project:` tags the server counts for the list.
 */
function projectLines(layout: Layout | undefined, tags: MemoryTag[]): ProjectLine[] {
  const lines = layout
    ? layout.projects.map(({ name, count }, at) => ({
        name,
        count,
        colour: projectColour(at, name),
      }))
    : tags
        .filter((one) => one.tag.startsWith(PROJECT_TAG))
        .map(({ tag, count }) => ({ name: tag.slice(PROJECT_TAG.length), count, colour: null }));
  return lines.filter((one) => one.name !== '').sort((a, b) => b.count - a.count);
}

const SELECT =
  'border-border-medium bg-surface-primary text-text-primary focus-visible:ring-text-primary h-11 w-full min-w-0 rounded-lg border ps-2 pe-6 text-sm focus-visible:ring-2 focus-visible:outline-none lg:h-10';

/**
 * The column beside the map and the list, the same for both (and, under 1024px, the content of the Filters sheet): the search, the kind and
 * the period, the projects with their colour on the map and their number of memories, the other labels, and the totals.
 */
export function MemoryColumn({
  archive,
  search,
  type,
  onType,
  range,
  onRange,
  project,
  onProject,
  tags,
  labels,
  onLabel,
  labelsNote,
  total,
  onHide,
}: {
  archive: MemoryArchive;
  /** The view's own search field; the sheet has none, since it sits beside the control that opens it. */
  search?: ReactNode;
  type: MemoryType | null;
  onType: (next: MemoryType | null) => void;
  range: MemoryWindow;
  onRange: (next: MemoryWindow) => void;
  project: string | null;
  onProject: (next: string | null) => void;
  tags: MemoryTag[];
  labels: string[];
  onLabel: (tag: string) => void;
  labelsNote?: string;
  /** The whole archive's number of memories as the list's route last said it, or `null`: used where there is no map. */
  total: number | null;
  onHide?: () => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  /** The team archive has no map, and somebody only in a team is served none. */
  const person = useIsPerson();
  const mapped = archive === 'mine' && !person;
  const query = useMapLayout(mapped);
  const layout = mapped ? query.data?.layout : undefined;
  const lines = useMemo(() => projectLines(layout, tags), [layout, tags]);
  const all = layout ? layout.count : total;
  /** Memories of no project are on the map in grey: named here so that the grey has a meaning, though no tag can list them. */
  const loose = layout?.projects.find((one) => one.name === '' && one.count > 0);
  const totals = [
    layout ? counted(localize, 'com_memory_map_themes', layout.themes.length, lang) : null,
    lines.length > 0 ? counted(localize, 'com_memory_map_projects', lines.length, lang) : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="memory-column">
      {search ? <div className="px-4 pt-4">{search}</div> : null}
      <div className="border-border-light grid shrink-0 grid-cols-[minmax(0,6fr)_minmax(0,7fr)] gap-2 border-b px-4 pt-3 pb-4">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-text-secondary text-xs">
            {localize('com_memory_map_detail_type')}
          </span>
          <select
            data-testid="memory-filter-type"
            className={SELECT}
            value={type ?? ''}
            onChange={(event) => onType((event.target.value || null) as MemoryType | null)}
          >
            <option value="">{localize('com_memory_filter_all')}</option>
            {MEMORY_TYPES.map((name) => (
              <option key={name} value={name}>
                {localize(TYPE_LABEL_KEY[name])}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-text-secondary text-xs">{localize('com_memory_window_label')}</span>
          <select
            data-testid="memory-filter-period"
            className={SELECT}
            value={range}
            onChange={(event) => onRange(event.target.value as MemoryWindow)}
          >
            {MEMORY_WINDOWS.map((name) => (
              <option key={name} value={name}>
                {localize(WINDOW_KEY[name])}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <ul aria-label={localize('com_memory_projects')} data-testid="memory-projects">
          <li>
            <ColumnRow
              testId="memory-project-all"
              name={localize('com_memory_projects_all')}
              count={all}
              on={project == null}
              onClick={() => onProject(null)}
            />
          </li>
          {lines.map((line) => (
            <li key={line.name}>
              <ColumnRow
                testId="memory-project"
                name={cleanMemoryText(line.name)}
                count={line.count}
                colour={line.colour}
                on={project === line.name}
                onClick={() => onProject(line.name)}
              />
            </li>
          ))}
          {loose ? (
            <li className={`${ROW_BOX} text-text-secondary`} data-testid="memory-project-none">
              <Swatch colour={projectColour(0, '')} />
              <span className="min-w-0 flex-1 truncate">
                {localize('com_memory_map_no_project')}
              </span>
              <span className="text-xs tabular-nums">{formatNumber(loose.count, lang)}</span>
            </li>
          ) : null}
        </ul>
      </div>
      <OtherLabels tags={tags} selected={labels} onToggle={onLabel} note={labelsNote} />
      {totals || onHide ? (
        <div className="border-border-light flex min-h-12 shrink-0 items-center gap-2 border-t py-1 pr-2 pl-4">
          <p className="text-text-secondary min-w-0 flex-1 text-xs" data-testid="memory-totals">
            {totals}
          </p>
          {onHide ? (
            <button
              type="button"
              data-testid="memory-column-hide"
              onClick={onHide}
              className="duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              <PanelLeftClose className="size-4" aria-hidden="true" />
              {localize('com_memory_column_hide')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
