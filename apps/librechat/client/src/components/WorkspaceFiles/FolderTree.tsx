import { useEffect, useRef, useState } from 'react';
import { ChevronRight, File, Folder, FolderOpen } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { joinPath } from './paths';
import { useFolder } from './useWorkspaceFiles';

const ROW =
  'flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none';

type TreeProps = {
  current: string;
  /** The file open in the preview, inside `current`. */
  openName: string | null;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onOpenFile: (folder: string, name: string) => void;
};

/** The tree is one tab stop: `stop` is the row that has it, and `onStop` moves it to the row that takes focus. */
type NodeProps = TreeProps & { stop: string; onStop: (key: string) => void };

/** A row's key: a folder's path, empty for the root; a file's is marked, since a file and a folder could share a path over time. */
const fileKey = (path: string) => `file:${path}`;

function Node({
  name,
  path,
  empty,
  ...tree
}: NodeProps & { name: string; path: string; empty: boolean }) {
  const { current, openName, expanded, onToggle, onOpen, onOpenFile, stop, onStop } = tree;
  const localize = useLocalize();
  const isOpen = expanded.has(path);
  const selected = current === path;
  /* A deep link reads its folders one level at a time: the tab stop goes to the current folder when its row arrives. */
  useEffect(() => {
    if (selected) {
      onStop(path);
    }
  }, [selected, path, onStop]);
  const { data } = useFolder(path, isOpen && !empty);
  /* A folder its parent now calls empty draws nothing, whatever its own listing still holds. */
  const entries = empty ? [] : (data?.entries ?? []);
  const folders = entries.filter((entry) => entry.type === 'folder');
  const files = entries
    .filter((entry) => entry.type === 'file')
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const Icon = isOpen ? FolderOpen : Folder;
  return (
    <li>
      <div className="flex items-center">
        {empty ? (
          <span className="size-9 shrink-0" />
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
            className="text-text-secondary hover:bg-surface-hover focus-visible:ring-text-primary flex size-9 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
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
          onFocus={() => onStop(path)}
          onClick={() => onOpen(path)}
          className={cn(
            ROW,
            selected
              ? 'bg-surface-active-alt text-text-primary font-semibold'
              : 'text-text-primary hover:bg-surface-hover',
          )}
        >
          <Icon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span className="sr-only">{localize('com_workspace_kind_folder')}</span>
          <span className="min-w-0 truncate">{name}</span>
        </button>
      </div>
      {isOpen && folders.length + files.length > 0 ? (
        <ul className="border-border-light ms-4 border-s ps-1">
          {folders.map((folder) => (
            <Node
              key={folder.name}
              {...tree}
              name={folder.name}
              path={joinPath(path, folder.name)}
              empty={folder.empty === true}
            />
          ))}
          {files.map((file) => {
            const isShown = selected && openName === file.name;
            return (
              <li key={file.name} className="flex items-center">
                <span className="size-9 shrink-0" />
                <button
                  type="button"
                  aria-current={isShown ? 'true' : undefined}
                  data-testid={`files-tree-file-${joinPath(path, file.name)}`}
                  data-tree-item={fileKey(joinPath(path, file.name))}
                  tabIndex={stop === fileKey(joinPath(path, file.name)) ? 0 : -1}
                  onFocus={() => onStop(fileKey(joinPath(path, file.name)))}
                  onClick={() => onOpenFile(path, file.name)}
                  className={cn(
                    ROW,
                    isShown
                      ? 'bg-surface-active-alt text-text-primary font-semibold'
                      : 'text-text-primary hover:bg-surface-hover',
                  )}
                >
                  <File aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
                  <span className="sr-only">{localize('com_workspace_kind_file')}</span>
                  <span className="min-w-0 truncate" dir="auto">
                    {file.name}
                  </span>
                </button>
              </li>
            );
          })}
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
 * The folders as a tree (from 1280px, the left of the page): one root per voice, each opening to its subfolders and then its files as it is
 * expanded. It draws no loading of its own: the table holds the page's one indicator. Buttons in nested lists with one tab stop between
 * them, moved with the arrows, so a folder of a thousand files is not a thousand stops before the table; the open folder is `aria-current`.
 * The open folder and the ones above it are expanded by the page, so the folder in the table is always visible here.
 */
export default function FolderTree(tree: TreeProps) {
  const { current, onOpen, onToggle } = tree;
  const localize = useLocalize();
  const { data } = useFolder('');
  const roots = data?.entries.filter((entry) => entry.type === 'folder') ?? [];
  const nav = useRef<HTMLElement>(null);
  const [stop, setStop] = useState(current);
  useEffect(() => setStop(current), [current]);
  /* The row that held the stop can be gone (moved, deleted, not read yet): the root takes it, so Tab always reaches the tree. */
  useEffect(() => {
    if (
      nav.current != null &&
      nav.current.querySelector('[data-tree-item][tabindex="0"]') == null
    ) {
      setStop('');
    }
  });
  return (
    <nav
      ref={nav}
      aria-label={localize('com_workspace_folders')}
      data-testid="files-tree"
      className="hidden w-56 shrink-0 self-start xl:block"
      onKeyDown={(event) => onTreeKey(event, onToggle)}
    >
      <button
        type="button"
        aria-current={current === '' ? 'page' : undefined}
        data-testid="files-tree-root"
        data-tree-item=""
        tabIndex={stop === '' ? 0 : -1}
        onFocus={() => setStop('')}
        onClick={() => onOpen('')}
        className={cn(
          ROW,
          'w-full',
          current === ''
            ? 'bg-surface-active-alt text-text-primary font-semibold'
            : 'text-text-primary hover:bg-surface-hover',
        )}
      >
        <Folder aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
        <span className="min-w-0 truncate">{localize('com_workspace_all_folders')}</span>
      </button>
      <ul className="mt-1">
        {roots.map((folder) => (
          <Node
            key={folder.name}
            {...tree}
            stop={stop}
            onStop={setStop}
            name={folder.name}
            path={folder.name}
            empty={folder.empty === true}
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
