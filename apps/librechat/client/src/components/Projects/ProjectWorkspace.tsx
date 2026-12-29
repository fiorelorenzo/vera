import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { useQueryClient } from '@tanstack/react-query';
import { useDefaultLayout } from 'react-resizable-panels';
import {
  Constants,
  QueryKeys,
  Permissions,
  ResourceType,
  PermissionTypes,
} from 'librechat-data-provider';
import {
  useGetResourcePermissionsQuery,
  useUpdateResourcePermissionsMutation,
} from 'librechat-data-provider/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpDown,
  Check,
  Folder,
  GitBranch,
  Info,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  Trash2,
  UserX,
} from 'lucide-react';
import {
  Button,
  DropdownPopup,
  EmptyState,
  ResizableHandleAlt,
  ResizablePanel,
  ResizablePanelGroup,
  TooltipAnchor,
} from '@librechat/client';
import type { ConversationListResponse } from 'librechat-data-provider';
import type { ComponentPropsWithRef } from 'react';
import type { ProjectRepository } from '~/data-provider';
import {
  useProjectRepositoriesQuery,
  useConversationsInfiniteQuery,
  useGithubStatusQuery,
  useProjectPagesQuery,
  useSetFirstQuestionAside,
  useGetStartupConfig,
  useProjectQuery,
  useProjectOpened,
} from '~/data-provider';
import ProjectInstructionsDialog from './ProjectInstructionsDialog';
import { useElementSize, useHasAccess, useLocalize, useNewConvo } from '~/hooks';
import useAskInProject from '~/hooks/useAskInProject';
import ProjectAudience from './ProjectAudience';
import TeamTakeOut from '~/components/Teams/TeamTakeOut';
import { useTakeableTeams, type TakeableTeam } from '~/data-provider/Teams';
import { cn } from '~/utils';
import useDocumentDirection from '~/hooks/useDocumentDirection';
import { Loading } from '~/components/Loading';
import { PAGE_LEADING, usePagePhone } from '~/components/PageShell';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { asksFirstQuestion, forgetFirstBrief, readFirstBrief } from './firstSteps';
import ProjectFirstQuestion from './ProjectFirstQuestion';
import ProjectShareFailed from './ProjectShareFailed';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import ProjectResources from './ProjectResources';
import ProjectChatList from './ProjectChatList';
import { clearMessagesCache } from '~/utils';
import ProjectEditor from './ProjectEditor';
import ProjectPlans from '~/components/Plans/ProjectPlans';
/** TENANT-ONLY: the project's pages, where the installation keeps them (`features.projects`). */
import PagesPanel from './Pages/PagesPanel';
import Proposals from './Pages/Proposals';
import LinkRepositoryDialog from './Pages/LinkRepositoryDialog';
import Work from './Pages/Work';
import Code from './Pages/Code';
import PhoneTabs from './Pages/PhoneTabs';
import Composer from './Pages/Composer';
import Meta from './Pages/Meta';
import store from '~/store';

type ChatSortField = 'updatedAt' | 'createdAt';

const WORKSPACE_PANEL_IDS_RTL = ['project-chats', 'project-details'];
const WORKSPACE_PANEL_IDS = ['project-details', 'project-chats'];
const DETAILS_PANEL_IDS_WITH_FILES = ['project-instructions', 'project-files'];
const DETAILS_PANEL_IDS = ['project-instructions'];

/** Both separators grab from a band this wide, and the junction that moves all three
 *  panels is where the two bands cross: at the library's 10px default the crossing is
 *  only ~4.5px of aim, so the bands are widened to keep it comfortable. Both stay
 *  inside the 12px gutters flanking each separator, so no panel content is covered. */
const RESIZE_TARGET_SIZE = { coarse: 32, fine: 22 };

/** A section is its header plus an empty-state card (badge, two wrapped lines); shrinking
 *  a panel past that would scroll chrome that has nothing to scroll, so the drag stops
 *  here instead. Panels holding content still scroll, which is the point of scrolling.
 *  The cap preserves that floor when the group is tall while the measured group height
 *  keeps both panels' floors feasible in short viewports. */
const DETAILS_PANEL_MAX_MIN_SIZE = 240;
const DETAILS_PANEL_HANDLE_ALLOWANCE = 1;

export default function ProjectWorkspace() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { projectId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const [sortBy, setSortBy] = useState<ChatSortField>('updatedAt');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [initialEditField, setInitialEditField] = useState<'name' | 'description'>('name');
  const isEditOpen = editingProjectId === projectId || searchParams.get('edit') === '1';
  const [isInstructionsOpen, setIsInstructionsOpen] = useState(false);
  /** TENANT-ONLY: the repository dialog, on a new link or one to make again; `?code=link` is GitHub's sign-in coming back to it. */
  const [linking, setLinking] = useState<{ again?: ProjectRepository } | null>(null);
  const isLinking = linking != null || searchParams.get('code') === 'link';
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const projectMenuId = useId();
  const sortMenuId = useId();
  const [isProjectMenuOpen, setIsProjectMenuOpen] = useState(false);
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const descriptionButtonRef = useRef<HTMLButtonElement>(null);
  const deleteMenuRef = useRef<HTMLButtonElement>(null);
  const instructionsButtonRef = useRef<HTMLButtonElement>(null);
  const { data: project, isLoading: isProjectLoading } = useProjectQuery(projectId);
  const { data: startupConfig } = useGetStartupConfig();
  const isRagEnabled = startupConfig?.ragEnabled === true;
  /** TENANT-ONLY: the installation keeps each project's pages. */
  const pagesOn = startupConfig?.projectPagesEnabled === true;
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const { newConversation } = useNewConvo();
  const activeProjectId = project?._id;
  /** TENANT-ONLY: a project shared with the person, whose record is its owner's alone. */
  const shared = project?.access;
  /** TENANT-ONLY: the owner's to change; in a project given to a team, its editors' too. */
  const mayInstruct = !shared || (shared === 'editor' && project?.instructionsTeam === true);
  useProjectOpened(activeProjectId, shared != null);
  /** TENANT-ONLY: whether this person may link a repository here: who edits the project, on an installation with a GitHub App. */
  const github = useGithubStatusQuery(pagesOn);
  const repositories = useProjectRepositoriesQuery(projectId, pagesOn);
  const mayLinkCode = github.data?.app?.signIn === true && repositories.data?.canLink === true;
  const closeLinking = () => {
    setLinking(null);
    if (searchParams.has('code')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('code');
      setSearchParams(nextParams, { replace: true });
    }
  };
  const startLinking = (again?: ProjectRepository) => setLinking({ again });
  const maySharePermission = useHasAccess({
    permissionType: PermissionTypes.SHARED_LINKS,
    permission: Permissions.CREATE,
  });
  /** An owner who lost the grant to share has no dialog, and must still be able to take a project back. */
  const { data: grants } = useGetResourcePermissionsQuery(ResourceType.PROJECT, projectId, {
    enabled: project != null && !shared && !maySharePermission,
    retry: false,
  });
  const revoke = useUpdateResourcePermissionsMutation();
  /* TENANT-ONLY: out of the team that owns it the project is private again, so that is asked first, in the same words. */
  const stopSharing = () => {
    if (grants?.projectTeam?.owning) {
      setTakingFrom(grants.projectTeam.owning);
      return;
    }
    revoke.mutate({
      resourceType: ResourceType.PROJECT,
      resourceId: projectId,
      data: { updated: [], removed: grants?.principals ?? [] },
    });
  };
  /* TENANT-ONLY: a member who may take things out of a team takes this project out of it from the menu. */
  const { teams: takeable } = useTakeableTeams(ResourceType.PROJECT, projectId, shared != null);
  const [takingFrom, setTakingFrom] = useState<TakeableTeam | null>(null);
  const isSmallScreen = usePagePhone();
  /** TENANT-ONLY: the question in place of the pages of a project nobody has written in yet. */
  const listing = useProjectPagesQuery(projectId).data;
  const pageList = listing?.pages;
  const setAside = useSetFirstQuestionAside();
  const asking =
    pagesOn &&
    asksFirstQuestion({
      shared: shared != null,
      offered: listing?.firstBrief === true,
      pending: readFirstBrief(projectId) != null,
      pages: pageList,
    });
  const briefWritten =
    pageList?.some((page) => page.path === 'brief.md' && page.op !== 'frame') === true;
  /** The brief just written from the person's words is the page to open. */
  const firstPage = readFirstBrief(projectId) != null ? 'brief.md' : undefined;
  useEffect(() => {
    if (briefWritten) {
      forgetFirstBrief(projectId);
    }
  }, [briefWritten, projectId]);

  /** Panel sizes are a workspace-wide preference, so they persist per browser
   *  rather than per project; the files panel keys its own layout so hiding it
   *  (no RAG service) does not overwrite the split used when it is present. */
  const direction = useDocumentDirection();
  const reversed = direction === 'rtl';
  /** With the pages the left side is what is read, so its split is its own, never the one kept for the head without them. */
  const workspaceId = pagesOn ? 'project-pages' : 'project-workspace';
  const workspaceLayout = useDefaultLayout({
    id: `${workspaceId}-layout`,
    panelIds: reversed ? WORKSPACE_PANEL_IDS_RTL : WORKSPACE_PANEL_IDS,
    storage: localStorage,
  });
  const detailsLayout = useDefaultLayout({
    id: 'project-details-layout',
    panelIds: isRagEnabled ? DETAILS_PANEL_IDS_WITH_FILES : DETAILS_PANEL_IDS,
    storage: localStorage,
  });
  const { ref: detailsGroupRef, height: detailsGroupHeight } = useElementSize<HTMLDivElement>();
  const detailsPanelMinSize = `${Math.min(
    DETAILS_PANEL_MAX_MIN_SIZE,
    Math.max(0, Math.floor((detailsGroupHeight - DETAILS_PANEL_HANDLE_ALLOWANCE) / 2)),
  )}px`;

  const startEditing = (field: 'name' | 'description') => {
    setInitialEditField(field);
    setEditingProjectId(projectId);
  };

  const finishEditing = () => {
    setEditingProjectId(null);
    if (searchParams.has('edit')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('edit');
      setSearchParams(nextParams, { replace: true });
    }
    requestAnimationFrame(() => {
      const target = initialEditField === 'description' ? descriptionButtonRef : titleButtonRef;
      target.current?.focus();
    });
  };

  const sortOptions = useMemo(
    () => [
      { value: 'updatedAt' as const, label: localize('com_ui_sort_updated') },
      { value: 'createdAt' as const, label: localize('com_ui_sort_created') },
    ],
    [localize],
  );
  const selectedSortLabel =
    sortOptions.find((option) => option.value === sortBy)?.label ?? localize('com_ui_sort_updated');

  const {
    data,
    fetchNextPage,
    isFetchingNextPage,
    isLoading: isConversationsLoading,
  } = useConversationsInfiniteQuery(
    {
      projectId: activeProjectId,
      sortBy,
      sortDirection: 'desc',
    },
    {
      enabled: Boolean(activeProjectId),
      staleTime: 30000,
      cacheTime: 300000,
    },
  );

  const conversations = useMemo(
    () => data?.pages.flatMap((page) => page.conversations) ?? [],
    [data?.pages],
  );

  const hasNextPage = useMemo(() => {
    const pages = data?.pages;
    if (!pages?.length) {
      return false;
    }
    const lastPage: ConversationListResponse = pages[pages.length - 1];
    return lastPage.nextCursor !== null;
  }, [data?.pages]);

  const startProjectChat = useCallback(() => {
    if (!activeProjectId) {
      return;
    }
    clearMessagesCache(queryClient, conversation?.conversationId);
    queryClient.invalidateQueries([QueryKeys.messages]);
    navigate(`/c/${Constants.NEW_CONVO}?projectId=${encodeURIComponent(activeProjectId)}`);
    newConversation({ template: { chatProjectId: activeProjectId } });
  }, [activeProjectId, conversation?.conversationId, navigate, newConversation, queryClient]);

  /** TENANT-ONLY: a question asked from the project page opens a chat of the project with it sent. */
  const askInNewChat = useAskInProject();
  const askInProject = (text: string) => {
    if (activeProjectId) {
      askInNewChat(activeProjectId, text);
    }
  };

  if (isProjectLoading) {
    return (
      <div className="bg-presentation text-text-primary flex h-full">
        <Loading label={localize('com_ui_loading')} />
      </div>
    );
  }

  if (!project) {
    return (
      <div className="bg-presentation flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-text-secondary text-sm">{localize('com_ui_project_not_found')}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => navigate('/projects')}>
          {localize('com_ui_all_projects')}
        </Button>
      </div>
    );
  }

  const ownHeader = isEditOpen ? (
    <ProjectEditor
      key={project._id}
      project={project}
      inputRef={nameInputRef}
      initialField={initialEditField}
      onDone={finishEditing}
    />
  ) : (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-4">
        <span className="bg-surface-secondary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl">
          <Folder className="size-5" aria-hidden="true" />
        </span>
        <h1 className="min-w-0">
          <Button
            ref={titleButtonRef}
            type="button"
            variant="inline-edit"
            onClick={() => startEditing('name')}
            className="min-h-10 w-full min-w-0"
          >
            <span className="line-clamp-2 min-w-0 text-xl font-semibold tracking-tight wrap-anywhere md:line-clamp-1">
              {project.name}
            </span>
            <span className="sr-only">, {localize('com_ui_project_edit_name')}</span>
          </Button>
        </h1>
        {pagesOn && maySharePermission ? (
          <ProjectAudience key={project._id} project={project} />
        ) : null}
      </div>
      <Button
        ref={descriptionButtonRef}
        type="button"
        variant="inline-edit"
        onClick={() => startEditing('description')}
        className="mt-1 min-h-10 w-full min-w-0"
      >
        <span className="text-text-secondary line-clamp-3 min-w-0 text-sm leading-relaxed font-normal wrap-anywhere">
          {project.description || localize('com_ui_add_description')}
        </span>
        <span className="sr-only">, {localize('com_ui_project_edit_description')}</span>
      </Button>
    </div>
  );

  /** A shared project's name and description are read, not buttons that edit them. */
  const detailsHeader = shared ? (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-4">
        <span className="bg-surface-secondary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl">
          <Folder className="size-5" aria-hidden="true" />
        </span>
        <h1 className="min-w-0 flex-1 text-xl font-semibold tracking-tight wrap-anywhere">
          {project.name}
        </h1>
      </div>
      {project.description ? (
        <p className="text-text-secondary mt-2 text-sm leading-relaxed wrap-anywhere">
          {project.description}
        </p>
      ) : null}
    </div>
  ) : (
    ownHeader
  );

  const instructionsSection = (
    <section
      className="border-border-light bg-surface-secondary flex h-full min-h-0 min-w-0 flex-col rounded-2xl border p-4"
      aria-labelledby="project-instructions-heading"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1">
          <h2 id="project-instructions-heading" className="text-text-primary text-sm font-semibold">
            {localize('com_ui_project_instructions')}
          </h2>
          <TooltipAnchor
            description={localize('com_ui_project_instructions_future_turns')}
            render={
              <Button
                type="button"
                variant="section-action"
                size="icon-xs"
                className="relative shrink-0 after:absolute after:-inset-1.5"
                aria-label={localize('com_ui_project_instructions_info')}
              >
                <Info className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
        </div>
        {mayInstruct ? (
          <Button
            ref={instructionsButtonRef}
            type="button"
            variant="ghost"
            size="sm"
            aria-label={localize('com_ui_project_edit_instructions')}
            onClick={() => setIsInstructionsOpen(true)}
          >
            <Pencil className="size-4" aria-hidden="true" />
            {localize('com_ui_edit')}
          </Button>
        ) : null}
      </div>
      <div
        role="region"
        aria-label={localize('com_ui_project_instructions_preview')}
        tabIndex={project.instructions?.trim() ? 0 : undefined}
        className="focus-visible:ring-text-primary min-h-0 flex-1 overflow-y-auto rounded-md focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
      >
        {project.instructions?.trim() ? (
          <p className="text-text-secondary text-base leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {project.instructions}
          </p>
        ) : (
          <EmptyState
            icon={NotebookPen}
            description={localize('com_ui_project_no_instructions')}
            className="h-full"
          />
        )}
      </div>
    </section>
  );

  const chatsSection = (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col"
      aria-labelledby="project-chats-heading"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2
          id="project-chats-heading"
          className="text-text-primary flex items-baseline gap-2 text-sm font-semibold"
        >
          {localize('com_ui_chats')}
          <span className="text-text-secondary tabular-nums">{project.conversationCount}</span>
        </h2>
        <DropdownPopup
          portal={true}
          focusLoop={true}
          unmountOnHide={true}
          menuId={sortMenuId}
          isOpen={isSortMenuOpen}
          setIsOpen={setIsSortMenuOpen}
          trigger={
            <Ariakit.MenuButton
              aria-label={localize('com_ui_sort_chats_by')}
              className="aria-expanded:bg-surface-hover"
              render={<Button type="button" variant="ghost" size="sm" />}
            >
              <ArrowUpDown className="size-4" aria-hidden="true" />
              {selectedSortLabel}
            </Ariakit.MenuButton>
          }
          items={sortOptions.map((option) => ({
            label: option.label,
            ariaChecked: sortBy === option.value,
            icon:
              sortBy === option.value ? (
                <Check className="text-text-secondary size-4" aria-hidden="true" />
              ) : (
                <span className="size-4" aria-hidden="true" />
              ),
            onClick: () => setSortBy(option.value),
          }))}
        />
      </div>
      <ProjectChatList
        conversations={conversations}
        isLoading={isConversationsLoading}
        isFetchingNextPage={isFetchingNextPage}
        hasNextPage={hasNextPage}
        sortBy={sortBy}
        emptyLabel={localize('com_ui_no_project_chats')}
        loadMore={() => fetchNextPage()}
      />
    </section>
  );

  const filesSection = isRagEnabled ? (
    <ProjectResources key={project._id} project={project} />
  ) : null;

  /** react-resizable-panels reads drag deltas physically, so under RTL the group
   *  stays LTR and renders these in reverse, each panel restoring the document
   *  direction for its content. */
  const question = asking ? (
    <ProjectFirstQuestion
      key={project._id}
      project={project}
      onLinkCode={mayLinkCode ? () => startLinking() : undefined}
      onInstructions={() => setIsInstructionsOpen(true)}
      onAside={() => {
        setAside.mutate(projectId);
        /* The question goes with its button: the focus goes to the project's name. */
        requestAnimationFrame(() => titleButtonRef.current?.focus());
      }}
    />
  ) : null;

  /** A phone's page while the question stands: it, what was linked, and the chats there are. */
  const phoneQuestion = question ? (
    <>
      {question}
      <Proposals projectId={project._id} />
      <Code projectId={project._id} onLink={startLinking} />
      <Work projectId={project._id} />
      {project.conversationCount ? (
        <div className="flex h-[26.25rem] flex-col">{chatsSection}</div>
      ) : null}
    </>
  ) : null;

  const workspacePanels = [
    <ResizablePanel
      key="details"
      id="project-details"
      {...(reversed ? { dir: direction } : {})}
      defaultSize={pagesOn ? '68' : '45'}
      minSize="25"
      maxSize="75"
      className="min-w-0"
    >
      <div className="flex h-full min-h-0 min-w-0 flex-col gap-4 py-6 ps-4 md:ps-6">
        <div className="pe-3">
          {detailsHeader}
          {pagesOn ? <Meta project={project} /> : null}
          <ProjectShareFailed key={project._id} projectId={project._id} />
        </div>
        {/** The gutter before the workspace separator lives on each section rather than
         *  this column, so the details group reaches the panel edge and its horizontal
         *  separator overlaps the vertical one. Dragging that overlap resizes both
         *  groups at once, which is what moves all three panels together. */}
        <div ref={detailsGroupRef} className="min-h-0 flex-1">
          {question ? <div className="h-full overflow-y-auto pe-3">{question}</div> : null}
          {!question && pagesOn ? (
            <div className="flex h-full min-h-0 flex-col gap-3 pe-3">
              <div className="min-h-0 flex-1">
                <PagesPanel
                  key={project._id}
                  projectId={project._id}
                  initialPath={firstPage}
                  onInstructions={mayInstruct ? () => setIsInstructionsOpen(true) : undefined}
                />
              </div>
              {filesSection != null && <div className="h-56 shrink-0">{filesSection}</div>}
            </div>
          ) : null}
          {!pagesOn ? (
            <ResizablePanelGroup
              orientation="vertical"
              id="project-details-panels"
              defaultLayout={detailsLayout.defaultLayout}
              onLayoutChanged={detailsLayout.onLayoutChanged}
              resizeTargetMinimumSize={RESIZE_TARGET_SIZE}
              className="h-full"
            >
              <ResizablePanel
                id="project-instructions"
                defaultSize="55"
                minSize={detailsPanelMinSize}
                className="min-h-0"
              >
                <div className="h-full pe-3 pb-3">{instructionsSection}</div>
              </ResizablePanel>
              {filesSection != null && (
                <>
                  <ResizableHandleAlt withHandle />
                  <ResizablePanel
                    id="project-files"
                    defaultSize="45"
                    minSize={detailsPanelMinSize}
                    className="min-h-0"
                  >
                    <div className="h-full pe-3 pt-3">{filesSection}</div>
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          ) : null}
        </div>
      </div>
    </ResizablePanel>,
    /* The separator binds to its neighbours when it mounts, so it remounts with the order;
     * the panels keep their keys and their content. */
    <ResizableHandleAlt key={`handle-${direction}`} withHandle />,
    <ResizablePanel
      key="chats"
      id="project-chats"
      {...(reversed ? { dir: direction } : {})}
      defaultSize={pagesOn ? '32' : '55'}
      minSize="25"
      className="min-w-0"
    >
      <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 py-6 ps-3 pe-4 md:pe-6">
        <div className="max-h-[55%] shrink-0 overflow-y-auto empty:hidden">
          <ProjectPlans projectId={project._id} />
        </div>
        {pagesOn ? <Proposals projectId={project._id} /> : null}
        {pagesOn ? (
          <div className="flex max-h-[55%] shrink-0 flex-col gap-3 overflow-y-auto">
            <Code projectId={project._id} onLink={startLinking} />
            <Work projectId={project._id} readOnly={shared != null} />
          </div>
        ) : null}
        <div className="min-h-0 flex-1">{chatsSection}</div>
      </div>
    </ResizablePanel>,
  ];

  return (
    <main className="bg-presentation text-text-primary flex h-full min-h-0 min-w-0 flex-col">
      <header className="border-border-light bg-presentation sticky top-0 z-10 border-b">
        <div className="flex h-14 w-full items-center gap-2 px-4 md:px-6">
          {isSmallScreen ? <OpenSidebar className={PAGE_LEADING} /> : null}
          <Button
            type="button"
            variant="section-action"
            size="sm"
            onClick={() => navigate('/projects')}
            className="-ms-1.5"
          >
            <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            {localize('com_ui_all_projects')}
          </Button>
          <Button
            type="button"
            size="sm"
            shape="round"
            className="ms-auto shrink-0"
            variant="default"
            onClick={startProjectChat}
            aria-label={localize('com_ui_new_chat_in_project', { name: project.name })}
          >
            <Plus className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">{localize('com_ui_new_chat')}</span>
          </Button>
          <DropdownPopup
            portal={true}
            focusLoop={true}
            unmountOnHide={true}
            menuId={projectMenuId}
            isOpen={isProjectMenuOpen}
            setIsOpen={setIsProjectMenuOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={localize('com_ui_project_options')}
                className={cn(
                  'aria-expanded:bg-surface-hover shrink-0',
                  shared && !mayLinkCode && takeable.length === 0 && 'hidden',
                )}
                render={<Button type="button" variant="outline" size="icon" />}
              >
                <MoreHorizontal className="size-5" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
            items={[
              ...(mayLinkCode
                ? [
                    {
                      label: localize('com_ui_project_code_link'),
                      icon: <GitBranch className="text-text-secondary size-4" aria-hidden="true" />,
                      onClick: () => startLinking(),
                    },
                  ]
                : []),
              ...takeable.map((team) => ({
                label: localize('com_audience_team_take_out', { team: team.name }),
                icon: <UserX className="text-text-secondary size-4" aria-hidden="true" />,
                onClick: () => setTakingFrom(team),
              })),
              ...(!shared && !maySharePermission && (grants?.principals.length ?? 0) > 0
                ? [
                    {
                      label: localize('com_ui_project_stop_sharing'),
                      icon: <UserX className="text-text-secondary size-4" aria-hidden="true" />,
                      onClick: stopSharing,
                    },
                  ]
                : []),
              ...(shared
                ? []
                : [
                    {
                      label: localize('com_ui_delete_project_action'),
                      icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
                      onClick: () => setIsDeleteOpen(true),
                      hideOnClick: false,
                      ref: deleteMenuRef,
                      render: (props: ComponentPropsWithRef<'button'>) => <button {...props} />,
                    },
                  ]),
            ]}
          />
        </div>
      </header>

      {isLinking && mayLinkCode ? (
        <LinkRepositoryDialog
          projectId={project._id}
          again={linking?.again}
          open
          onOpenChange={closeLinking}
        />
      ) : null}
      <TeamTakeOut
        resourceType={ResourceType.PROJECT}
        resourceId={projectId}
        name={project.name}
        team={takingFrom}
        returnsTo={takingFrom?.returnsTo}
        onClose={() => setTakingFrom(null)}
        onDone={() => navigate('/projects')}
      />
      <ProjectDeleteDialog
        open={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
        project={project}
        triggerRef={deleteMenuRef}
      />
      <ProjectInstructionsDialog
        open={isInstructionsOpen}
        onOpenChange={setIsInstructionsOpen}
        project={project}
        triggerRef={instructionsButtonRef}
      />

      {isSmallScreen ? (
        /** Panels need a bounded height to resize against, which a stacked phone
         *  layout cannot give them; scroll the column instead. */
        <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-6">
          {detailsHeader}
          <ProjectShareFailed key={project._id} projectId={project._id} />
          <ProjectPlans projectId={project._id} />
          {phoneQuestion ??
            (pagesOn ? (
              <>
                <Meta project={project} />
                <PhoneTabs
                  status={
                    <div className="flex flex-col gap-3">
                      <Proposals projectId={project._id} />
                      <PagesPanel
                        key={project._id}
                        projectId={project._id}
                        initialPath={firstPage}
                        stacked
                        treeHidden
                      />
                    </div>
                  }
                  pages={
                    <PagesPanel
                      key={project._id}
                      projectId={project._id}
                      stacked
                      onInstructions={mayInstruct ? () => setIsInstructionsOpen(true) : undefined}
                    />
                  }
                  work={
                    <div className="flex flex-col gap-4">
                      <Code projectId={project._id} onLink={startLinking} />
                      <Work
                        projectId={project._id}
                        readOnly={shared != null}
                        empty={
                          <p className="text-text-secondary text-sm">
                            {localize('com_ui_project_work_no_tracker')}
                          </p>
                        }
                      />
                    </div>
                  }
                  chats={<div className="flex h-[26.25rem] flex-col">{chatsSection}</div>}
                />
                {filesSection != null && <div className="h-72 shrink-0">{filesSection}</div>}
              </>
            ) : (
              <>
                <div className="h-72 shrink-0">{instructionsSection}</div>
                {filesSection != null && <div className="h-72 shrink-0">{filesSection}</div>}
                <div className="flex min-h-[26.25rem] flex-col">{chatsSection}</div>
              </>
            ))}
        </div>
      ) : (
        <ResizablePanelGroup
          key={workspaceId}
          orientation="horizontal"
          id={workspaceId}
          defaultLayout={workspaceLayout.defaultLayout}
          onLayoutChanged={workspaceLayout.onLayoutChanged}
          resizeTargetMinimumSize={RESIZE_TARGET_SIZE}
          className="min-h-0 flex-1"
          {...(reversed ? { dir: 'ltr' } : {})}
        >
          {reversed ? workspacePanels.reverse() : workspacePanels}
        </ResizablePanelGroup>
      )}
      {pagesOn && !asking ? <Composer name={project.name} onAsk={askInProject} /> : null}
    </main>
  );
}
