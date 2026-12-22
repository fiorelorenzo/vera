import { ChevronRight, File, Folder, FolderOpen } from 'lucide-react';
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

function Node({
  name,
  path,
  empty,
  ...tree
}: TreeProps & { name: string; path: string; empty: boolean }) {
  const { current, openName, expanded, onToggle, onOpen, onOpenFile } = tree;
  const localize = useLocalize();
  const isOpen = expanded.has(path);
  const selected = current === path;
  const { data } = useFolder(path, isOpen && !empty);
  const folders = data?.entries.filter((entry) => entry.type === 'folder') ?? [];
  const files = (data?.entries.filter((entry) => entry.type === 'file') ?? []).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const Icon = isOpen ? FolderOpen : Folder;
  return (
    <li>
      <div className="flex items-center">
        {empty ? (
          <span className="size-9 shrink-0" />
        ) : (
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
        )}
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
                  onClick={() => onOpenFile(path, file.name)}
                  className={cn(
                    ROW,
                    isShown
                      ? 'bg-surface-active-alt text-text-primary font-semibold'
                      : 'text-text-primary hover:bg-surface-hover',
                  )}
                >
                  <File aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate" dir="auto">
                    {file.name}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * The folders as a tree (from 1280px, the left of the page): one root per voice, each opening to its subfolders and then its files as it is expanded. It draws no loading of its own: the table holds the page's one indicator. A list of
 * buttons in nested lists, not an ARIA tree widget: every folder is reached with Tab and opened with Enter, and the open one is `aria-current`.
 * The open folder and the ones above it are expanded by the page, so the folder in the table is always visible here.
 */
export default function FolderTree(tree: TreeProps) {
  const { current, onOpen } = tree;
  const localize = useLocalize();
  const { data } = useFolder('');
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
      <ul className="mt-1">
        {roots.map((folder) => (
          <Node
            key={folder.name}
            {...tree}
            name={folder.name}
            path={folder.name}
            empty={folder.empty === true}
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
