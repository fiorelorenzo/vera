import { ChevronRight, Folder, FolderOpen } from 'lucide-react';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { joinPath } from './paths';
import { useFolder } from './useWorkspaceFiles';

const ROW =
  'flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none';

function Node({
  name,
  path,
  current,
  expanded,
  onToggle,
  onOpen,
}: {
  name: string;
  path: string;
  current: string;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
}) {
  const localize = useLocalize();
  const isOpen = expanded.has(path);
  const selected = current === path;
  const { data, isLoading } = useFolder(path, isOpen);
  const folders = data?.entries.filter((entry) => entry.type === 'folder') ?? [];
  const Icon = isOpen ? FolderOpen : Folder;
  return (
    <li>
      <div className="flex items-center">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={localize(isOpen ? 'com_workspace_collapse' : 'com_workspace_expand', {
            name,
          })}
          data-testid={`files-tree-toggle-${path}`}
          onClick={() => onToggle(path)}
          className="text-text-secondary hover:bg-surface-hover focus-visible:ring-text-primary flex size-9 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn('h-4 w-4 motion-safe:transition-transform', isOpen && 'rotate-90')}
          />
        </button>
        <button
          type="button"
          aria-current={selected ? 'page' : undefined}
          data-testid={`files-tree-folder-${path}`}
          onClick={() => onOpen(path)}
          className={cn(
            ROW,
            selected
              ? 'bg-surface-active-alt text-text-primary font-semibold'
              : 'text-text-primary hover:bg-surface-hover',
          )}
        >
          <Icon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span className="min-w-0 truncate">{name}</span>
        </button>
      </div>
      {isOpen && (isLoading || folders.length > 0) ? (
        <ul className="border-border-light ms-4 border-s ps-1">
          {isLoading ? (
            <li className="text-text-secondary px-2 py-1 text-xs">
              {localize('com_workspace_loading')}
            </li>
          ) : null}
          {folders.map((folder) => (
            <Node
              key={folder.name}
              name={folder.name}
              path={joinPath(path, folder.name)}
              current={current}
              expanded={expanded}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * The folders as a tree (from 1280px, the left of the page): one root per voice, each opening to its subfolders as it is expanded. A list of
 * buttons in nested lists, not an ARIA tree widget: every folder is reached with Tab and opened with Enter, and the open one is `aria-current`.
 * The open folder and the ones above it are expanded by the page, so the folder in the table is always visible here.
 */
export default function FolderTree({
  current,
  expanded,
  onToggle,
  onOpen,
}: {
  current: string;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
}) {
  const localize = useLocalize();
  const { data, isLoading } = useFolder('');
  const roots = data?.entries.filter((entry) => entry.type === 'folder') ?? [];
  return (
    <nav
      aria-label={localize('com_workspace_folders')}
      data-testid="files-tree"
      className="hidden w-56 shrink-0 self-start xl:block"
    >
      <button
        type="button"
        aria-current={current === '' ? 'page' : undefined}
        data-testid="files-tree-root"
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
      {isLoading ? (
        <Loading className="min-h-24 p-4" label={localize('com_workspace_loading')} />
      ) : null}
      <ul className="mt-1">
        {roots.map((folder) => (
          <Node
            key={folder.name}
            name={folder.name}
            path={folder.name}
            current={current}
            expanded={expanded}
            onToggle={onToggle}
            onOpen={onOpen}
          />
        ))}
      </ul>
    </nav>
  );
}

/** The paths to expand so that `path` and what is in it show in the tree: the folder and every one above it. */
export function prefixesOf(path: string): string[] {
  const names = path.split('/').filter(Boolean);
  return names.map((_, at) => names.slice(0, at + 1).join('/'));
}
