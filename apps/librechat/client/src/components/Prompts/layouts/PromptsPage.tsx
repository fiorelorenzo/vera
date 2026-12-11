import { useCallback, useEffect, useRef, useState } from 'react';
import { useRecoilState } from 'recoil';
import { useNavigate, useParams } from 'react-router-dom';
import { Pencil, Search, Trash2 } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { PermissionBits, ResourceType, SystemCategories } from 'librechat-data-provider';
import type { TPromptGroup } from 'librechat-data-provider';
import {
  useAuthContext,
  useCategories,
  useDebounce,
  useLocalize,
  useResourcePermissions,
} from '~/hooks';
import { DetailPanel, PageShell, PageTabs } from '~/components/PageShell';
import type { PageTab } from '~/components/PageShell';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { Chips } from '~/components/Skills/library/Chips';
import SkillState from '~/components/Skills/display/SkillState';
import { dayOf } from '~/components/Skills/library/SkillsTable';
import { useGetPromptGroup } from '~/data-provider';
import { usePromptGroupsContext } from '~/Providers';
import { Loading } from '~/components/Loading';
import { useTranslation } from 'react-i18next';
import PromptDetails from '../display/PromptDetails';
import DeletePromptGroupDialog from '../dialogs/DeletePromptGroup';
import CreatePromptButton from '../buttons/CreatePromptButton';
import CategoryIcon from '../utils/CategoryIcon';
import store from '~/store';

type Scope = 'all' | 'mine' | 'shared';
const SCOPE_VALUE: Record<Scope, string> = {
  all: '',
  mine: SystemCategories.MY_PROMPTS,
  shared: SystemCategories.SHARED_PROMPTS,
};
const SCOPE_LABEL = {
  all: 'com_prompts_tab_all',
  mine: 'com_prompts_tab_mine',
  shared: 'com_prompts_tab_shared',
} as const;

/** The tab a stored category value is: only the two scopes are tabs; a category chosen as a chip leaves the tab on "all". */
function scopeOf(value: string): Scope {
  if (value === SystemCategories.MY_PROMPTS) {
    return 'mine';
  }
  return value === SystemCategories.SHARED_PROMPTS ? 'shared' : 'all';
}

const snippetOf = (group: TPromptGroup) =>
  typeof group.oneliner === 'string' && group.oneliner.length > 0
    ? group.oneliner
    : (group.productionPrompt?.prompt ?? '');

/** One prompt: Apri as the one neutral action (the detail holds Usa), Modifica and Elimina in the three-dot menu where the person may. */
function PromptRow({
  group,
  open,
  categoryLabel,
  onOpen,
  onEdit,
  onDelete,
}: {
  group: TPromptGroup;
  open: boolean;
  categoryLabel: string;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { hasPermission } = useResourcePermissions(ResourceType.PROMPTGROUP, group._id ?? '');
  const items = [
    ...(hasPermission(PermissionBits.EDIT)
      ? [
          {
            id: 'edit',
            icon: Pencil,
            label: localize('com_ui_edit'),
            onSelect: onEdit,
          },
        ]
      : []),
    ...(hasPermission(PermissionBits.DELETE)
      ? [
          {
            id: 'delete',
            icon: Trash2,
            label: localize('com_ui_delete'),
            destructive: true,
            onSelect: onDelete,
          },
        ]
      : []),
  ];
  return (
    <GridRow
      columns="prompts"
      testId={`prompt-row-${group._id}`}
      state={open ? 'open' : undefined}
      className={open ? 'bg-surface-active-alt' : undefined}
    >
      <Cell>
        <button
          type="button"
          aria-current={open ? 'true' : undefined}
          data-testid={`prompt-open-${group._id}`}
          onClick={onOpen}
          className="focus-visible:ring-text-primary flex min-h-11 w-full min-w-0 items-start gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
        >
          <CategoryIcon
            category={group.category ?? ''}
            className="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-0">
            <span className="text-text-primary block truncate text-sm font-medium">
              {group.name}
            </span>
            <span className="text-text-secondary line-clamp-2 text-xs">{snippetOf(group)}</span>
          </span>
        </button>
      </Cell>
      <Cell label={localize('com_prompts_col_category')} className="text-text-primary text-sm">
        {categoryLabel || '\u2013'}
      </Cell>
      <Cell
        label={localize('com_prompts_col_command')}
        className="text-text-primary font-mono text-sm"
      >
        {group.command ? `/${group.command}` : '\u2013'}
      </Cell>
      <Cell label={localize('com_skills_col_changed')} className="text-text-secondary text-sm">
        {dayOf(group.updatedAt?.toString(), i18n?.language ?? 'en')}
      </Cell>
      <Cell actions>
        <Button type="button" variant="outline" className="min-h-11" onClick={onOpen}>
          {localize('com_skills_open')}
        </Button>
        <RowMenu subject={group.name} testId={`prompt-menu-${group._id}`} items={items} />
      </Cell>
    </GridRow>
  );
}

/** The open prompt in the side panel: its detail with Usa in chat and Condividi, then Modifica and the three-dot menu. */
function PromptPanel({
  promptId,
  onEdit,
  onGone,
}: {
  promptId: string;
  onEdit: () => void;
  onGone: () => void;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const query = useGetPromptGroup(promptId);
  const [deleting, setDeleting] = useState(false);
  const { hasPermission } = useResourcePermissions(ResourceType.PROMPTGROUP, promptId);
  if (query.isLoading) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (query.isError || !query.data) {
    return <SkillState variant="error" title={localize('com_prompts_not_found')} />;
  }
  const group = query.data;
  const canEdit = hasPermission(PermissionBits.EDIT) || group.author === user?.id;
  const canDelete = hasPermission(PermissionBits.DELETE) || group.author === user?.id;
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        {canEdit ? (
          <Button type="button" className="min-h-11" onClick={onEdit}>
            <Pencil className="size-4" aria-hidden="true" />
            {localize('com_ui_edit')}
          </Button>
        ) : null}
        {canDelete ? (
          <RowMenu
            subject={group.name}
            testId="prompt-detail-menu"
            items={[
              {
                id: 'delete',
                icon: Trash2,
                label: localize('com_ui_delete'),
                destructive: true,
                onSelect: () => setDeleting(true),
              },
            ]}
          />
        ) : null}
      </div>
      <PromptDetails group={group} />
      {deleting ? (
        <DeletePromptGroupDialog
          group={group}
          onClose={() => setDeleting(false)}
          onDeleted={onGone}
        />
      ) : null}
    </div>
  );
}

/**
 * The Prompt page on the shared frame (LOR-1059): title and one line, three tabs (all, mine, shared) with the categories as chips, a gridded list
 * (cards on a phone) and the open prompt in a side panel. The editor is `/prompts/:promptId/edit`.
 */
export default function PromptsPage() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { promptId } = useParams();
  const context = usePromptGroupsContext();
  const [category, setCategory] = useRecoilState(store.promptsCategory);
  const [name, setName] = useRecoilState(store.promptsName);
  const [searchTerm, setSearchTerm] = useState(name);
  const debounced = useDebounce(searchTerm, 400);
  const { categories: found } = useCategories({
    className: 'h-4 w-4',
    hasAccess: context?.hasAccess,
  });
  const categories = found as Array<{ value: string; label: string }>;
  const [deleting, setDeleting] = useState<TPromptGroup | null>(null);

  useEffect(() => setName(debounced), [debounced, setName]);

  const scope = scopeOf(category);
  const chosenCategory = scope === 'all' ? category : '';
  const tabs: Array<PageTab<Scope>> = (['all', 'mine', 'shared'] as const).map((id) => ({
    id,
    label: localize(SCOPE_LABEL[id]),
  }));
  const categoryLabels = new Map(categories.map((one) => [one.value, one.label]));

  const groups = context?.promptGroups ?? [];
  const hasMore = context?.nextCursor != null;
  const more = useRef<HTMLButtonElement>(null);
  const fetchNextPage = context?.fetchNextPage;
  const fetching = context?.isFetchingNextPage ?? false;
  useEffect(() => {
    const node = more.current;
    if (node == null || typeof IntersectionObserver === 'undefined') return undefined;
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !fetching) void fetchNextPage?.();
    });
    watcher.observe(node);
    return () => watcher.disconnect();
  }, [fetchNextPage, hasMore, fetching]);

  const closeDetail = useCallback(() => navigate('/prompts'), [navigate]);
  const loading = context?.groupsQuery.isLoading === true;
  const open = groups.find((group) => group._id === promptId);

  return (
    <PageShell width="wide" title={localize('com_ui_prompts')} actions={<CreatePromptButton />}>
      <p className="text-text-secondary text-sm">{localize('com_prompts_page_subtitle')}</p>
      <div className="mt-5">
        <PageTabs
          tabs={tabs}
          active={scope}
          onChange={(next) => setCategory(SCOPE_VALUE[next])}
          label={localize('com_prompts_tabs_label')}
          idPrefix="prompts"
        />
      </div>
      <div className="flex items-start gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2" role="search">
            <Chips<string>
              label={localize('com_prompts_category_label')}
              value={chosenCategory}
              onChange={setCategory}
              options={[
                { value: '', label: localize('com_prompts_category_all') },
                ...categories
                  .filter((one) => one.value !== '')
                  .map((one) => ({ value: one.value, label: one.label })),
              ]}
            />
            <label className="relative ml-auto min-w-0 flex-1 sm:max-w-xs">
              <span className="sr-only">{localize('com_ui_filter_prompts_name')}</span>
              <Search
                className="text-text-tertiary pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder={localize('com_ui_filter_prompts_name')}
                maxLength={100}
                className="bg-surface-secondary h-11 rounded-xl pl-9"
              />
            </label>
          </div>
          {loading ? <Loading label={localize('com_ui_loading')} /> : null}
          {!loading && groups.length === 0 ? (
            <SkillState
              title={
                name !== '' || category !== ''
                  ? localize('com_prompts_none_match')
                  : localize('com_ui_no_prompts_title')
              }
            />
          ) : null}
          {groups.length > 0 ? (
            <Grid
              label={localize('com_ui_prompt_groups')}
              columns="prompts"
              testId="prompts-table"
              headers={[
                { id: 'name', label: localize('com_skills_col_name') },
                { id: 'category', label: localize('com_prompts_col_category') },
                { id: 'command', label: localize('com_prompts_col_command') },
                { id: 'changed', label: localize('com_skills_col_changed') },
                { id: 'actions', label: localize('com_skills_col_actions') },
              ]}
            >
              {groups.map((group) => (
                <PromptRow
                  key={group._id}
                  group={group}
                  open={group._id === promptId}
                  categoryLabel={categoryLabels.get(group.category ?? '') ?? group.category ?? ''}
                  onOpen={() => navigate(`/prompts/${group._id}`)}
                  onEdit={() => navigate(`/prompts/${group._id}/edit`)}
                  onDelete={() => setDeleting(group)}
                />
              ))}
            </Grid>
          ) : null}
          {hasMore ? (
            <Button
              ref={more}
              type="button"
              variant="outline"
              className="mx-auto"
              loading={fetching}
              onClick={() => void fetchNextPage?.()}
            >
              {localize('com_memory_more')}
            </Button>
          ) : null}
        </div>
        {promptId ? (
          <DetailPanel label={open?.name ?? localize('com_ui_prompts')} onClose={closeDetail}>
            <PromptPanel
              promptId={promptId}
              onEdit={() => navigate(`/prompts/${promptId}/edit`)}
              onGone={closeDetail}
            />
          </DetailPanel>
        ) : null}
      </div>
      {deleting ? (
        <DeletePromptGroupDialog
          group={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            if (deleting._id === promptId) closeDetail();
          }}
        />
      ) : null}
    </PageShell>
  );
}
