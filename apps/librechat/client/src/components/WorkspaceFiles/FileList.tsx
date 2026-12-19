import {
  ChevronRight,
  Download,
  File as FileIcon,
  FileText,
  Folder,
  FolderInput,
  Image as ImageIcon,
  Trash2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import type { RowMenuItem } from '~/components/TenantSettings/RowMenu';
import { useLocalize } from '~/hooks';
import { cn, formatSize, formatWhen } from '~/utils';
import { previewKindOf } from './paths';
import type { WorkspaceEntry } from './types';
import store from '~/store';

export type EntryHandlers = {
  onOpen: (entry: WorkspaceEntry) => void;
  onDownload: (entry: WorkspaceEntry) => void;
  onMove: (entry: WorkspaceEntry) => void;
  onDelete: (entry: WorkspaceEntry) => void;
};

/** Folders first, then files, each by name as a person reads it (numbers by value). The service lists by code point. */
export function sortEntries(entries: WorkspaceEntry[]): WorkspaceEntry[] {
  return [...entries].sort((a, b) => {
    if ((a.type === 'folder') !== (b.type === 'folder')) {
      return a.type === 'folder' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function iconOf(entry: WorkspaceEntry): LucideIcon {
  if (entry.type === 'folder') {
    return Folder;
  }
  const kind = previewKindOf(entry.name);
  if (kind === 'image') {
    return ImageIcon;
  }
  return kind === 'none' ? FileIcon : FileText;
}

function NameCell({
  entry,
  onOpen,
  selected,
}: {
  entry: WorkspaceEntry;
  onOpen: () => void;
  selected: boolean;
}) {
  const localize = useLocalize();
  const Icon = iconOf(entry);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={selected ? 'true' : undefined}
      aria-label={localize(
        entry.type === 'folder' ? 'com_workspace_open_folder' : 'com_workspace_open_file',
        { name: entry.name },
      )}
      data-testid="files-entry"
      data-name={entry.name}
      className="focus-visible:ring-text-primary flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
    >
      <Icon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
      <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium" dir="auto">
        {entry.name}
      </span>
      {entry.type === 'folder' ? (
        <ChevronRight aria-hidden="true" className="text-text-tertiary h-4 w-4 shrink-0" />
      ) : null}
    </button>
  );
}

/** What a row can do besides open: a file is downloaded, either is moved or deleted. A voice's own folder (the top) is none of those. */
function useMenuItems(
  entry: WorkspaceEntry,
  handlers: EntryHandlers,
  withDownload: boolean,
): RowMenuItem[] {
  const localize = useLocalize();
  return [
    ...(withDownload && entry.type === 'file'
      ? [
          {
            id: 'download',
            icon: Download,
            label: localize('com_ui_download'),
            onSelect: () => handlers.onDownload(entry),
          },
        ]
      : []),
    {
      id: 'move',
      icon: FolderInput,
      label: localize('com_workspace_move'),
      onSelect: () => handlers.onMove(entry),
    },
    {
      id: 'delete',
      icon: Trash2,
      label: localize('com_workspace_delete'),
      destructive: true,
      onSelect: () => handlers.onDelete(entry),
    },
  ];
}

function Size({ entry, lang }: { entry: WorkspaceEntry; lang: string }) {
  return entry.type === 'file' ? (
    <>{formatSize(entry.size, lang)}</>
  ) : (
    <span aria-hidden="true">—</span>
  );
}

function When({ entry, lang }: { entry: WorkspaceEntry; lang: string }) {
  return entry.modifiedAt ? (
    <time dateTime={entry.modifiedAt}>{formatWhen(entry.modifiedAt, lang)}</time>
  ) : (
    <span aria-hidden="true">—</span>
  );
}

const HEAD = 'px-3 py-2.5 text-xs font-semibold text-text-secondary';
const CELL = 'border-l border-border-light px-3 py-1 align-middle';

function TableRow({
  entry,
  top,
  selected,
  handlers,
  lang,
}: {
  entry: WorkspaceEntry;
  top: boolean;
  selected: boolean;
  handlers: EntryHandlers;
  lang: string;
}) {
  const localize = useLocalize();
  const items = useMenuItems(entry, handlers, false);
  return (
    <tr
      data-testid="files-row"
      data-selected={selected ? 'true' : 'false'}
      className={cn(
        'border-border-light even:bg-surface-secondary h-12 border-b last:border-b-0',
        selected ? 'bg-surface-active-alt even:bg-surface-active-alt' : 'bg-presentation',
      )}
    >
      <td className="max-w-0 px-3 py-1 align-middle">
        <NameCell entry={entry} selected={selected} onOpen={() => handlers.onOpen(entry)} />
      </td>
      <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>
        <span className="text-text-primary text-sm">
          <Size entry={entry} lang={lang} />
        </span>
      </td>
      <td className={`${CELL} whitespace-nowrap tabular-nums`}>
        <span className="text-text-primary text-sm">
          <When entry={entry} lang={lang} />
        </span>
      </td>
      <td className="border-border-light border-l px-2 py-1 align-middle whitespace-nowrap">
        {top ? (
          <span className="sr-only">{localize('com_workspace_no_actions')}</span>
        ) : (
          <div className="flex items-center justify-end gap-1">
            {entry.type === 'file' ? (
              <Button
                type="button"
                variant="subtle"
                size="icon"
                className="size-9"
                data-testid="files-download"
                aria-label={localize('com_workspace_download_named', { name: entry.name })}
                title={localize('com_ui_download')}
                onClick={() => handlers.onDownload(entry)}
              >
                <Download aria-hidden="true" className="h-4 w-4" />
              </Button>
            ) : null}
            <RowMenu subject={entry.name} items={items} testId="files-menu" />
          </div>
        )}
      </td>
    </tr>
  );
}

function PhoneRow({
  entry,
  top,
  selected,
  handlers,
  lang,
}: {
  entry: WorkspaceEntry;
  top: boolean;
  selected: boolean;
  handlers: EntryHandlers;
  lang: string;
}) {
  const items = useMenuItems(entry, handlers, true);
  const Icon = iconOf(entry);
  const localize = useLocalize();
  return (
    <li
      data-testid="files-card"
      className={cn(
        'border-border-light flex items-center border-b last:border-b-0',
        selected && 'bg-surface-active-alt',
      )}
    >
      <button
        type="button"
        onClick={() => handlers.onOpen(entry)}
        aria-label={localize(
          entry.type === 'folder' ? 'com_workspace_open_folder' : 'com_workspace_open_file',
          { name: entry.name },
        )}
        data-name={entry.name}
        data-testid="files-entry"
        className="focus-visible:ring-text-primary flex min-h-14 min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left focus-visible:ring-2 focus-visible:outline-none"
      >
        <Icon aria-hidden="true" className="text-text-secondary h-5 w-5 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="text-text-primary block truncate text-sm font-medium" dir="auto">
            {entry.name}
          </span>
          <span className="text-text-secondary block truncate text-xs tabular-nums">
            {entry.type === 'file' ? <Size entry={entry} lang={lang} /> : null}
            {entry.type === 'file' && entry.modifiedAt ? ' · ' : null}
            {entry.modifiedAt ? <When entry={entry} lang={lang} /> : null}
          </span>
        </span>
        {entry.type === 'folder' ? (
          <ChevronRight aria-hidden="true" className="text-text-tertiary h-4 w-4 shrink-0" />
        ) : null}
      </button>
      {top ? null : <RowMenu subject={entry.name} items={items} testId="files-menu" />}
    </li>
  );
}

/**
 * A folder's entries: from 760px a gridded table (name, size, modified, then the row's actions: one neutral main action, the others in its menu), under it
 * a list of rows that drill into folders and open a file's preview. `top` is the list of voices' folders, which are opened and never moved or deleted.
 */
export default function FileList({
  entries,
  top,
  selectedName,
  handlers,
}: {
  entries: WorkspaceEntry[];
  top: boolean;
  selectedName: string | null;
  handlers: EntryHandlers;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const sorted = sortEntries(entries);
  return (
    <>
      <div
        role="region"
        tabIndex={0}
        aria-label={localize('com_workspace_title')}
        className="border-border-medium focus-visible:ring-text-primary hidden overflow-x-auto rounded-sm border focus-visible:ring-2 focus-visible:outline-none min-[760px]:block"
      >
        <table className="w-full table-fixed border-collapse text-left" data-testid="files-table">
          <caption className="sr-only">{localize('com_workspace_title')}</caption>
          <colgroup>
            <col />
            <col className="w-24" />
            <col className="w-32" />
            <col className="w-28" />
          </colgroup>
          <thead>
            <tr className="border-border-heavy bg-surface-secondary border-b-2">
              <th scope="col" className={HEAD}>
                {localize('com_workspace_col_name')}
              </th>
              <th scope="col" className={`${HEAD} border-border-light border-l text-right`}>
                {localize('com_workspace_col_size')}
              </th>
              <th scope="col" className={`${HEAD} border-border-light border-l`}>
                {localize('com_workspace_col_modified')}
              </th>
              <th scope="col" className={`${HEAD} border-border-light border-l`}>
                <span className="sr-only">{localize('com_workspace_col_actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((entry) => (
              <TableRow
                key={entry.name}
                entry={entry}
                top={top}
                selected={entry.name === selectedName}
                handlers={handlers}
                lang={lang}
              />
            ))}
          </tbody>
        </table>
      </div>
      <ul
        data-testid="files-cards"
        aria-label={localize('com_workspace_title')}
        className="border-border-medium rounded-md border min-[760px]:hidden"
      >
        {sorted.map((entry) => (
          <PhoneRow
            key={entry.name}
            entry={entry}
            top={top}
            selected={entry.name === selectedName}
            handlers={handlers}
            lang={lang}
          />
        ))}
      </ul>
    </>
  );
}
