import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Download,
  File,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  Image,
  Trash2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import type { RowMenuItem } from '~/components/TenantSettings/RowMenu';
import useAgentNames from '~/hooks/Config/useAgentNames';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { joinPath, parentOf, previewKindOf, sortEntries } from './paths';
import { errorCode, useFolder } from './useWorkspaceFiles';
import type { WorkspaceEntry } from './types';

const ROW =
  'flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none';

/** The row under a folder row is what carries the highlight, so the row's menu sits inside it. */
const rowClass = (current: boolean) =>
  cn(
    'group flex items-center rounded-md transition-colors',
    current ? 'bg-surface-active-alt font-semibold' : 'hover:bg-surface-hover',
  );

/** Shown on hover and while the row has the focus or its menu is open; always where there is no hover to have. */
const MENU =
  'shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [&:has([data-state=open])]:opacity-100 [@media(hover:none)]:opacity-100 [&_button]:border-transparent [&_button]:bg-transparent';

const NAME = 'line-clamp-2 min-w-0 [overflow-wrap:anywhere]';

const LIST_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_BUSY: 'com_workspace_error_busy',
  WORKSPACE_NOT_FOUND: 'com_workspace_folder_gone',
};

/** A folder that could not be listed: why, and the way on (again, or back to the top when it is gone). */
export function FolderError({
  error,
  onRetry,
  onTop,
}: {
  error: unknown;
  onRetry: () => void;
  onTop: () => void;
}) {
  const localize = useLocalize();
  const code = errorCode(error);
  const gone = code === 'WORKSPACE_NOT_FOUND';
  return (
    <div
      role="alert"
      data-testid="files-error"
      className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-md border px-3 py-3 text-sm font-normal"
    >
      <p>{localize(LIST_ERROR[code ?? ''] ?? 'com_workspace_error')}</p>
      <Button type="button" variant="outline" size="sm" onClick={gone ? onTop : onRetry}>
        {localize(gone ? 'com_workspace_all_folders' : 'com_workspace_retry')}
      </Button>
    </div>
  );
}

function iconOf(name: string): LucideIcon {
  const kind = previewKindOf(name);
  if (kind === 'image') {
    return Image;
  }
  return kind === 'none' ? File : FileText;
}

export type EntryHandlers = {
  onDownload: (path: string) => void;
  /** Absent where there is nowhere to move to: somebody only in a team has one folder. */
  onMove?: (path: string, entry: WorkspaceEntry) => void;
  onDelete: (path: string, entry: WorkspaceEntry) => void;
};

type TreeProps = EntryHandlers & {
  current: string;
  /** The whole path of the file open in the preview. */
  openPath: string | null;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  /** A folder's row was chosen: it becomes the current folder, and opens or closes. */
  onOpen: (path: string, empty: boolean) => void;
  onOpenFile: (folder: string, name: string) => void;
};

/** The tree is one tab stop: `stop` is the row that has it (with its menu), and `onStop` moves it to the row that takes focus. */
type NodeProps = TreeProps & {
  stop: string;
  onStop: (key: string) => void;
  /** What an agent's folder, at the top, is shown as. */
  agentName: (id: string) => string;
};

/** A row's key: a folder's path, empty for the root; a file's is marked, since a file and a folder could share a path over time. */
const fileKey = (path: string) => `file:${path}`;

/** What a row can do besides open: a file is downloaded, either is moved or deleted. */
function EntryMenu({
  entry,
  path,
  tabbable,
  onDownload,
  onMove,
  onDelete,
}: EntryHandlers & { entry: WorkspaceEntry; path: string; tabbable: boolean }) {
  const localize = useLocalize();
  const items: RowMenuItem[] = [
    ...(entry.type === 'file'
      ? [
          {
            id: 'download',
            icon: Download,
            label: localize('com_ui_download'),
            onSelect: () => onDownload(path),
          },
        ]
      : []),
    ...(onMove
      ? [
          {
            id: 'move',
            icon: FolderInput,
            label: localize('com_workspace_move'),
            onSelect: () => onMove(path, entry),
          },
        ]
      : []),
    {
      id: 'delete',
      icon: Trash2,
      /* With nowhere to move to there is no bin either: the delete is for good. */
      label: localize(onMove ? 'com_workspace_delete' : 'com_ui_delete'),
      destructive: true,
      onSelect: () => onDelete(path, entry),
    },
  ];
  return (
    <span className={MENU}>
      <RowMenu
        subject={entry.name}
        items={items}
        testId={`files-menu-${path}`}
        tabIndex={tabbable ? 0 : -1}
      />
    </span>
  );
}

function FileRow({ entry, path, ...tree }: NodeProps & { entry: WorkspaceEntry; path: string }) {
  const { current, openPath, onOpenFile, stop, onStop } = tree;
  const localize = useLocalize();
  const key = fileKey(path);
  const shown = openPath === path;
  const Icon = iconOf(entry.name);
  const row = useRef<HTMLDivElement>(null);
  /* The open file of the current folder is where Tab enters the tree, once its row is read. */
  const home = shown && parentOf(path) === current;
  useEffect(() => {
    if (home) {
      onStop(key);
    }
  }, [home, key, onStop]);
  /* A deep link can open a file far down a long folder. */
  useEffect(() => {
    if (shown) {
      row.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [shown]);
  return (
    <li>
      <div ref={row} className={rowClass(shown)} onFocus={() => onStop(key)}>
        <span className="w-9 shrink-0" />
        <button
          type="button"
          aria-current={shown ? 'true' : undefined}
          data-testid={`files-tree-file-${path}`}
          data-tree-item={key}
          tabIndex={stop === key ? 0 : -1}
          title={entry.name}
          onClick={() => {
            if (entry.type === 'file') {
              onOpenFile(path.slice(0, path.lastIndexOf('/')), entry.name);
            }
          }}
          className={cn(ROW, 'text-text-primary')}
        >
          <Icon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span className="sr-only">{localize('com_workspace_kind_file')}</span>
          <span className={NAME} dir="auto">
            {entry.name}
          </span>
        </button>
        <EntryMenu {...tree} entry={entry} path={path} tabbable={stop === key} />
      </div>
    </li>
  );
}

function Node({ entry, path, ...tree }: NodeProps & { entry: WorkspaceEntry; path: string }) {
  const { current, openPath, expanded, onToggle, onOpen, stop, onStop } = tree;
  const localize = useLocalize();
  const name = path.includes('/') ? entry.name : tree.agentName(entry.name);
  const empty = entry.empty === true;
  const isOpen = expanded.has(path);
  const selected = current === path;
  /* A deep link reads its folders one level at a time: the tab stop goes to the current folder when its row arrives. */
  /* Unless the open file is in it: then its row is the stop, and closing it leaves the stop there. */
  const holdsOpen = useRef(false);
  holdsOpen.current = openPath != null && parentOf(openPath) === path;
  useEffect(() => {
    if (selected && !holdsOpen.current) {
      onStop(path);
    }
  }, [selected, path, onStop]);
  const { data, isLoading, isError, error, refetch } = useFolder(path, isOpen && !empty);
  /* A folder its parent now calls empty draws nothing, whatever its own listing still holds. */
  const entries = empty ? [] : sortEntries(data?.entries ?? []);
  const Icon = isOpen && !empty ? FolderOpen : Folder;
  return (
    <li>
      {/* The open file's own row carries the highlight for its folder. */}
      <div
        className={rowClass(selected && (openPath == null || parentOf(openPath) !== path))}
        onFocus={() => onStop(path)}
      >
        {empty ? (
          <span className="w-9 shrink-0" />
        ) : (
          <button
            type="button"
            tabIndex={-1}
            aria-expanded={isOpen}
            aria-label={localize(isOpen ? 'com_workspace_collapse' : 'com_workspace_expand', {
              name,
            })}
            data-testid={`files-tree-toggle-${path}`}
            onClick={() => {
              onStop(path);
              onToggle(path);
            }}
            className="text-text-secondary focus-visible:ring-text-primary flex h-11 w-9 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn('h-4 w-4 motion-safe:transition-transform', isOpen && 'rotate-90')}
            />
          </button>
        )}
        <button
          type="button"
          aria-current={selected ? 'page' : undefined}
          aria-expanded={empty ? undefined : isOpen}
          data-testid={`files-tree-folder-${path}`}
          data-tree-item={path}
          tabIndex={stop === path ? 0 : -1}
          title={name}
          onClick={() => onOpen(path, empty)}
          className={cn(ROW, 'text-text-primary')}
        >
          <Icon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span className="sr-only">{localize('com_workspace_kind_folder')}</span>
          <span className={NAME} dir="auto">
            {name}
          </span>
        </button>
        {/* A voice's own folder, at the top, is opened and never moved or deleted. */}
        {path.includes('/') ? (
          <EntryMenu {...tree} entry={entry} path={path} tabbable={stop === path} />
        ) : null}
      </div>
      {/* Under 1024px the tree is the page: it is where an empty folder is said. */}
      {selected && (empty || (data != null && entries.length === 0)) ? (
        <p className="text-text-secondary py-1 ps-11 text-sm lg:hidden">
          {localize('com_workspace_empty_title')}
        </p>
      ) : null}
      {isOpen && !empty ? (
        <ul className="border-border-light ms-4 border-s ps-1">
          {isLoading ? (
            <li>
              <Loading
                className="h-auto min-h-0 flex-none gap-2 p-2 [&_svg]:size-6"
                label={localize('com_workspace_loading')}
              />
            </li>
          ) : null}
          {/* The current folder's failure is said once, above the tree. */}
          {isError && !selected ? (
            <li>
              <FolderError error={error} onRetry={refetch} onTop={() => onOpen('', true)} />
            </li>
          ) : null}
          {entries.map((child) =>
            child.type === 'folder' ? (
              <Node key={child.name} {...tree} entry={child} path={joinPath(path, child.name)} />
            ) : (
              <FileRow key={child.name} {...tree} entry={child} path={joinPath(path, child.name)} />
            ),
          )}
          {data?.truncated ? (
            <li className="text-text-secondary px-2 py-1 text-xs">
              {localize('com_workspace_truncated')}
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Moves focus through the rows with the arrows: up and down, Home and End, right to open a folder, left to close it or go to its parent. */
function onTreeKey(event: KeyboardEvent<HTMLElement>, onToggle: (path: string) => void): void {
  /* A chord is the browser's: Alt and Left is Back. */
  if (event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const row = (event.target as HTMLElement).closest<HTMLElement>('[data-tree-item]');
  if (row == null) {
    return;
  }
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-tree-item]'));
  const at = rows.indexOf(row);
  const open = row.getAttribute('aria-expanded');
  const parent = () =>
    row.closest('ul')?.closest('li')?.querySelector<HTMLElement>('[data-tree-item]') ?? rows[0];
  let next: HTMLElement | undefined;
  if (event.key === 'ArrowDown') {
    next = rows[at + 1];
  } else if (event.key === 'ArrowUp') {
    next = rows[at - 1];
  } else if (event.key === 'Home') {
    next = rows[0];
  } else if (event.key === 'End') {
    next = rows[rows.length - 1];
  } else if (event.key === 'ArrowRight') {
    if (open === 'false') {
      onToggle(row.dataset.treeItem ?? '');
    } else if (open === 'true') {
      next = rows[at + 1];
    }
  } else if (event.key === 'ArrowLeft') {
    if (open === 'true') {
      onToggle(row.dataset.treeItem ?? '');
    } else {
      next = parent();
    }
  } else {
    return;
  }
  event.preventDefault();
  next?.focus();
}

/**
 * The folders and files as a tree, the one place a file is picked: one root per voice, each opening to its subfolders and then its files as it is
 * expanded, every row below a voice's own folder with its actions in a menu. Buttons in nested lists with one tab stop between them (the row and its
 * menu), moved with the arrows, so a folder of a thousand files is not a thousand stops; the current folder is `aria-current`. The current folder and
 * the ones above it are expanded by the page, so a linked file is visible here.
 */
export default function FolderTree(tree: TreeProps) {
  const { current, openPath, onOpen, onToggle } = tree;
  const localize = useLocalize();
  const { data, isLoading } = useFolder('');
  const folders = data?.entries.filter((entry) => entry.type === 'folder') ?? [];
  const agentName = useAgentNames(folders.map((entry) => entry.name));
  const roots = [...folders].sort((a, b) =>
    agentName(a.name).localeCompare(agentName(b.name), undefined, {
      numeric: true,
      sensitivity: 'base',
    }),
  );
  const nav = useRef<HTMLElement>(null);
  const [stop, setStop] = useState(current);
  useEffect(() => setStop(current), [current]);
  const openKey = openPath != null && parentOf(openPath) === current ? fileKey(openPath) : null;
  useEffect(() => {
    if (openKey != null) {
      setStop(openKey);
    }
  }, [openKey]);
  /* The row that held the stop can be gone (moved, deleted, not read yet): the root takes it, so Tab always reaches the tree. */
  useEffect(() => {
    if (
      nav.current != null &&
      nav.current.querySelector('[data-tree-item][tabindex="0"]') == null
    ) {
      setStop('');
    }
  });
  if (isLoading) {
    return <Loading label={localize('com_workspace_loading')} />;
  }
  return (
    <nav
      ref={nav}
      aria-label={localize('com_workspace_folders')}
      data-testid="files-tree"
      onKeyDown={(event) => onTreeKey(event, onToggle)}
    >
      <div className={rowClass(current === '')}>
        <button
          type="button"
          aria-current={current === '' ? 'page' : undefined}
          data-testid="files-tree-root"
          data-tree-item=""
          tabIndex={stop === '' ? 0 : -1}
          onFocus={() => setStop('')}
          onClick={() => onOpen('', true)}
          className={cn(ROW, 'text-text-primary')}
        >
          <Folder aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span className="min-w-0 truncate">{localize('com_workspace_all_folders')}</span>
        </button>
      </div>
      <ul className="mt-1">
        {roots.map((folder) => (
          <Node
            key={folder.name}
            {...tree}
            stop={stop}
            onStop={setStop}
            agentName={agentName}
            entry={folder}
            path={folder.name}
          />
        ))}
      </ul>
      {data?.truncated ? (
        <p className="text-text-secondary px-2 py-1 text-xs">
          {localize('com_workspace_truncated')}
        </p>
      ) : null}
    </nav>
  );
}

/** The paths to expand so that `path` and what is in it show in the tree: the folder and every one above it. */
export function prefixesOf(path: string): string[] {
  const names = path.split('/').filter(Boolean);
  return names.map((_, at) => names.slice(0, at + 1).join('/'));
}
