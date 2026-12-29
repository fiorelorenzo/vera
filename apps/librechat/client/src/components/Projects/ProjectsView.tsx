import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Ellipsis, Folder, FolderPlus, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button, FilterInput, DropdownPopup, buttonVariants } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { ProjectSort } from './ProjectsSortMenu';
import type { MenuItemProps } from '~/common';
import { useGetStartupConfig, useProjectsInfiniteQuery } from '~/data-provider';
import useProjectGroups, { ProjectGroupHeading } from './useProjectGroups';
import ProjectCreateDialog from './ProjectCreateDialog';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import ProjectEditDialog from './ProjectEditDialog';
import ProjectsSortMenu from './ProjectsSortMenu';
import { InlineMark, Loading } from '~/components/Loading';
import TeamsNearby from '~/components/Teams/TeamsNearby';
import { PageShell } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';
import { cn, formatDay } from '~/utils';

function formatActivity(project: TChatProject, lang: string | undefined) {
  const value = project.lastConversationAt ?? project.updatedAt ?? project.createdAt;
  return formatDay(value, lang, { year: 'always' }) || null;
}

function ProjectCard({
  project,
  onOpen,
}: {
  project: TChatProject;
  onOpen: (projectId: string) => void;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const menuId = useId();
  const editMenuRef = useRef<HTMLButtonElement>(null);
  const deleteMenuRef = useRef<HTMLButtonElement>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  /** The dialog items keep the menu open so it does not steal focus from the
   *  dialog mounting beside it; closing the dialog closes the menu too. */
  const closeMenuWith = (setOpen: (open: boolean) => void, open: boolean) => {
    setOpen(open);
    if (!open) {
      setIsMenuOpen(false);
    }
  };
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const activity = formatActivity(project, lang);
  const menuItems = useMemo<MenuItemProps[]>(
    () => [
      {
        id: `${menuId}-edit`,
        label: localize('com_ui_edit_project'),
        icon: <Pencil className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => setIsEditOpen(true),
        hideOnClick: false,
        ref: editMenuRef,
        render: (props) => <button {...props} />,
      },
      {
        id: `${menuId}-delete`,
        label: localize('com_ui_delete'),
        icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => setIsDeleteOpen(true),
        hideOnClick: false,
        ref: deleteMenuRef,
        render: (props) => <button {...props} />,
      },
    ],
    [localize, menuId],
  );

  return (
    <article
      className={cn(
        'group/project border-border-light bg-surface-secondary relative flex min-h-[8.5rem] max-w-full min-w-0 flex-col rounded-2xl border',
        'hover:border-border-medium hover:bg-surface-hover transition-colors duration-150 ease-out motion-reduce:transition-none',
        isMenuOpen && 'bg-surface-hover',
      )}
    >
      <Button
        type="button"
        variant="card"
        size="tile"
        className="min-h-[8.5rem] w-full max-w-full min-w-0 flex-1 flex-col items-stretch"
        onClick={() => onOpen(project._id)}
      >
        <span className="bg-surface-tertiary text-text-secondary group-hover/project:text-text-primary flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors">
          <Folder className="size-4" aria-hidden="true" />
        </span>
        <span className="text-text-primary mt-2.5 line-clamp-2 max-w-full min-w-0 text-sm font-semibold tracking-tight wrap-anywhere md:line-clamp-1">
          {project.name}
          {project.unseen ? (
            <>
              <span
                aria-hidden="true"
                data-testid="project-unseen-dot"
                className="bg-status-info ms-2 inline-block size-2 rounded-full align-middle"
              />
              <span className="sr-only">, {localize('com_ui_unread')}</span>
            </>
          ) : null}
        </span>
        {project.description ? (
          <span className="text-text-secondary mt-1 line-clamp-2 max-w-full min-w-0 text-sm leading-relaxed text-pretty wrap-anywhere">
            {project.description}
          </span>
        ) : null}
        <span className="text-text-secondary mt-auto flex max-w-full min-w-0 items-center gap-2 pt-3 text-xs tabular-nums">
          {/** TENANT-ONLY: the count of chats is the owner's; a shared project says it is shared. */}
          <span>
            {project.access ? localize('com_ui_project_shared_with_you') : null}
            {!project.access &&
              (project.conversationCount === 1
                ? localize('com_ui_project_chat_count_single')
                : localize('com_ui_project_chat_count', {
                    count: project.conversationCount,
                  }))}
          </span>
          {activity ? (
            <>
              <span aria-hidden="true">·</span>
              <time dateTime={project.lastConversationAt ?? project.updatedAt ?? project.createdAt}>
                {activity}
              </time>
            </>
          ) : null}
        </span>
      </Button>
      <div className={cn('absolute inset-e-2 top-2', project.access && 'hidden')}>
        <DropdownPopup
          portal={true}
          focusLoop={true}
          unmountOnHide={true}
          menuId={menuId}
          isOpen={isMenuOpen}
          setIsOpen={setIsMenuOpen}
          className="z-[125]"
          minWidth="11rem"
          iconClassName="me-2 text-text-secondary"
          trigger={
            <Ariakit.MenuButton
              aria-label={localize('com_ui_more_options')}
              className={cn(
                buttonVariants({ variant: 'row-action', size: 'icon-sm' }),
                'text-text-secondary rounded-lg',
                isMenuOpen && 'bg-surface-hover-alt text-text-primary',
              )}
            >
              <Ellipsis className="h-4 w-4" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
          items={menuItems}
        />
      </div>
      <ProjectEditDialog
        open={isEditOpen}
        onOpenChange={(open) => closeMenuWith(setIsEditOpen, open)}
        project={project}
        triggerRef={editMenuRef}
      />
      <ProjectDeleteDialog
        open={isDeleteOpen}
        onOpenChange={(open) => closeMenuWith(setIsDeleteOpen, open)}
        project={project}
        triggerRef={deleteMenuRef}
      />
    </article>
  );
}

export default function ProjectsView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ProjectSort>('lastConversationAt');
  const [isCreating, setIsCreating] = useState(searchParams.get('new') === '1');
  const deferredSearch = useDeferredValue(search);
  const { data: startupConfig } = useGetStartupConfig();
  const [pageSentinel, setPageSentinel] = useState<HTMLDivElement | null>(null);

  const { data, fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isLoading } =
    useProjectsInfiniteQuery({
      search: deferredSearch || undefined,
      sortBy,
      sortDirection: sortBy === 'name' ? 'asc' : 'desc',
    });

  const projects = useMemo(() => data?.pages.flatMap((page) => page.projects) ?? [], [data?.pages]);
  const grouped = data?.pages[0]?.grouped === true;
  const groups = useProjectGroups(projects, grouped, 'com_ui_your_projects');

  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setIsCreating(true);
    }
  }, [searchParams]);

  const handleCreateDialogChange = (open: boolean) => {
    setIsCreating(open);
    if (!open && searchParams.get('new') === '1') {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('new');
      setSearchParams(nextParams, { replace: true });
    }
  };

  const loadMore = useCallback(() => {
    if (hasNextPage === true && !isFetching) {
      /** `cancelRefetch: false` so a scroll burst coalesces into one request
       *  instead of each intersection restarting the page in flight. */
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [fetchNextPage, hasNextPage, isFetching]);

  /** The list scrolls inside `<main>`, so the viewport root would clip the
   *  sentinel and only report it once it is already on screen; observing the
   *  scroll container lets `rootMargin` prefetch a page ahead of the edge. */
  useEffect(() => {
    const root = pageSentinel?.closest('main');
    if (pageSentinel == null || root == null) {
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          loadMore();
        }
      },
      { root, rootMargin: '600px 0px' },
    );
    observer.observe(pageSentinel);
    return () => observer.disconnect();
  }, [loadMore, pageSentinel]);

  return (
    <PageShell
      width="wide"
      title={localize('com_ui_projects')}
      actions={
        <>
          {/** TENANT-ONLY: the pages new projects start from, where projects keep pages. */}
          {startupConfig?.projectPagesEnabled === true ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => navigate('/projects/frame')}
            >
              {localize('com_ui_project_frame')}
            </Button>
          ) : null}
          <Button type="button" variant="default" size="sm" onClick={() => setIsCreating(true)}>
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_new_project')}
          </Button>
        </>
      }
    >
      <div className="flex flex-1 flex-col">
        {/** TENANT-ONLY: grouped, each group is titled, so the list has one line of search and order and no title of its own. */}
        <div className="flex items-center justify-between gap-3">
          <FilterInput
            inputId="projects-search"
            type="text"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            label={localize('com_ui_search_projects')}
            containerClassName="w-full min-w-0 md:max-w-md"
          />
          {grouped && !isLoading && projects.length > 0 ? (
            <ProjectsSortMenu sortBy={sortBy} onSortChange={setSortBy} />
          ) : null}
        </div>
        {grouped ? null : (
          <div className="mt-6 flex min-h-8 items-center justify-between gap-3">
            <h2 className="text-text-primary text-sm font-medium">
              {localize('com_ui_your_projects')}
            </h2>
            {!isLoading && projects.length > 0 ? (
              <ProjectsSortMenu sortBy={sortBy} onSortChange={setSortBy} />
            ) : null}
          </div>
        )}

        <ProjectCreateDialog
          open={isCreating}
          onOpenChange={handleCreateDialogChange}
          onCreated={(project) => navigate(`/projects/${project._id}`)}
        />

        <div className="mt-4 flex flex-1 flex-col">
          {isLoading && <Loading label={localize('com_ui_loading')} />}
          {!isLoading && projects.length > 0 && (
            <div className="flex flex-col gap-6">
              {groups.map((group) => (
                <section key={group.key} aria-label={group.label}>
                  {group.label != null ? (
                    <ProjectGroupHeading group={group} className="mb-2" />
                  ) : null}
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3">
                    {group.projects.map((project) => (
                      <ProjectCard
                        key={project._id}
                        project={project}
                        onOpen={(projectId) => navigate(`/projects/${projectId}`)}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
          {!isLoading && projects.length === 0 && (
            <div className="bg-surface-secondary flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
              <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
                <FolderPlus className="h-7 w-7" aria-hidden="true" />
              </span>
              <h3 className="text-text-primary mt-4 text-base font-semibold text-balance">
                {search ? localize('com_ui_no_matching_projects') : localize('com_ui_no_projects')}
              </h3>
              {!search ? (
                <>
                  <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
                    {localize('com_ui_add_first_project')}
                  </p>
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className="mt-5"
                    onClick={() => setIsCreating(true)}
                  >
                    <FolderPlus className="h-4 w-4" aria-hidden="true" />
                    {localize('com_ui_new_project')}
                  </Button>
                </>
              ) : null}
            </div>
          )}
        </div>

        {hasNextPage && (
          <div
            ref={setPageSentinel}
            className="text-text-primary flex h-16 shrink-0 items-center justify-center"
            role="status"
            aria-live="polite"
            aria-label={localize('com_ui_loading')}
          >
            {isFetchingNextPage ? <InlineMark /> : null}
          </div>
        )}
        <TeamsNearby className="border-border-light mt-6 max-w-sm border-t pt-3" />
      </div>
    </PageShell>
  );
}
