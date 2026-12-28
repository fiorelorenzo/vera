import { useState } from 'react';
import { ArrowLeft, FilePlus2 } from 'lucide-react';
import { Button, Input, useToastContext } from '@librechat/client';
import { useProjectPagesQuery, useSaveProjectPage } from '~/data-provider';
import { groupPages, isTextPage, pageTitle } from './tree';
import { NotificationSeverity } from '~/common';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import PageView from './PageView';
import { cn } from '~/utils';

/** How many notes the tree shows before "all of them". */
const NOTES_SHOWN = 3;

type PagesPanelProps = {
  projectId: string;
  /** Stacked (a phone) rather than the tree beside the page. */
  stacked?: boolean;
  /** The open page alone: the phone's status tab. */
  treeHidden?: boolean;
  /** Opens the project's instructions, which are the record's and not a page. */
  onInstructions?: () => void;
  /** The page open at first, instead of the status one. */
  initialPath?: string;
};

/** A project's tree of pages and the one that is open: the status page first, as the chats see it. */
export default function PagesPanel({
  projectId,
  stacked,
  treeHidden,
  onInstructions,
  initialPath,
}: PagesPanelProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data, isLoading, isError } = useProjectPagesQuery(projectId);
  const create = useSaveProjectPage(projectId);
  const [chosen, setChosen] = useState<string | null>(initialPath ?? null);
  const [allNotes, setAllNotes] = useState(false);
  const [newPath, setNewPath] = useState<string | null>(null);

  if (isLoading) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (isError || !data) {
    return (
      <p role="alert" className="text-text-secondary text-sm">
        {localize('com_ui_project_pages_unavailable')}
      </p>
    );
  }

  const paths = data.pages.map((page) => page.path);
  const readOnly = data.project?.access === 'viewer';
  /** Stacked, the tree and the page take each other's place, so nothing is open until a page is picked. */
  const first =
    stacked && !treeHidden
      ? null
      : (['status.md', 'brief.md'].find((path) => paths.includes(path)) ?? paths[0] ?? null);
  const open = chosen != null && paths.includes(chosen) ? chosen : first;

  const addPage = (value: string) => {
    const path = isTextPage(value) ? value : `${value}.md`;
    create.mutate(
      { path, content: '', base: null },
      {
        onSuccess: () => {
          setChosen(path);
          setNewPath(null);
        },
        onError: () =>
          showToast({
            message: localize('com_ui_project_page_create_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          }),
      },
    );
  };

  if (treeHidden && open != null) {
    return <PageView key={open} projectId={projectId} path={open} readOnly={readOnly} />;
  }

  if (stacked && open != null) {
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setChosen(null)}
        >
          <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          {localize('com_ui_project_pages')}
        </Button>
        <PageView key={open} projectId={projectId} path={open} readOnly={readOnly} />
      </div>
    );
  }

  const item = 'w-full truncate rounded-md px-2 py-1.5 text-start text-sm';
  return (
    <div className={cn('flex min-h-0 min-w-0 gap-4', stacked ? 'flex-col' : 'h-full flex-row')}>
      <nav
        aria-label={localize('com_ui_project_pages')}
        className={cn(
          'min-w-0 shrink-0',
          stacked ? 'w-full' : 'border-border-light w-52 overflow-y-auto border-e pe-2',
        )}
      >
        {groupPages(data.pages).map((group) => {
          const isNotes = group.label === 'com_ui_project_notes';
          const shown = isNotes && !allNotes ? group.entries.slice(0, NOTES_SHOWN) : group.entries;
          return (
            <div key={group.label} className="mb-3">
              <h3 className="text-text-secondary px-2 pb-1 text-xs font-medium">
                {localize(group.label)}
              </h3>
              <ul>
                {shown.map((page) => (
                  <li key={page.path}>
                    <button
                      type="button"
                      aria-current={page.path === open ? 'page' : undefined}
                      onClick={() => setChosen(page.path)}
                      className={cn(
                        item,
                        page.path === open
                          ? 'bg-surface-active-alt text-text-primary font-medium'
                          : 'text-text-primary hover:bg-surface-hover',
                      )}
                    >
                      {pageTitle(page.path, localize)}
                    </button>
                  </li>
                ))}
              </ul>
              {shown.length < group.entries.length ? (
                <button
                  type="button"
                  className={cn(item, 'text-text-secondary hover:bg-surface-hover')}
                  onClick={() => setAllNotes(true)}
                >
                  {localize('com_ui_project_all_notes', { count: group.entries.length })}
                </button>
              ) : null}
            </div>
          );
        })}
        {onInstructions ? (
          <button
            type="button"
            className={cn(item, 'text-text-primary hover:bg-surface-hover')}
            onClick={onInstructions}
          >
            {localize('com_ui_project_instructions')}
          </button>
        ) : null}
        {!readOnly && newPath == null ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => setNewPath('')}>
            <FilePlus2 className="size-4" aria-hidden="true" />
            {localize('com_ui_project_new_page')}
          </Button>
        ) : null}
        {!readOnly && newPath != null ? (
          <form
            className="flex flex-col gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (newPath.trim()) {
                addPage(newPath.trim());
              }
            }}
          >
            <Input
              ref={(node) => node?.focus()}
              aria-label={localize('com_ui_project_new_page_name')}
              placeholder={localize('com_ui_project_new_page_name')}
              value={newPath}
              onChange={(event) => setNewPath(event.target.value)}
              onKeyDown={(event) => event.key === 'Escape' && setNewPath(null)}
            />
          </form>
        ) : null}
      </nav>
      {stacked ? null : (
        <div className="min-w-0 flex-1 overflow-y-auto pe-3">
          {open != null ? (
            <PageView key={open} projectId={projectId} path={open} readOnly={readOnly} />
          ) : (
            <p className="text-text-secondary text-sm">{localize('com_ui_project_no_pages')}</p>
          )}
        </div>
      )}
    </div>
  );
}
