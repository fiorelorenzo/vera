import { useCallback, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Input, useMediaQuery } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CreateSkillDialog } from '~/components/Skills/dialogs';
import { CreateSkillMenu } from '~/components/Skills/buttons';
import DeleteSkillDialog from '~/components/Skills/dialogs/DeleteSkill';
import SkillState from '~/components/Skills/display/SkillState';
import { useDebounce, useHasAccess, useLocalize, useSkillActiveState } from '~/hooks';
import {
  DETAIL_DOCKED_QUERY,
  DetailPanel,
  PageShell,
  PageTabs,
  pageTabPanelId,
} from '~/components/PageShell';
import type { PageTab } from '~/components/PageShell';
import { Loading } from '~/components/Loading';
import { Chips } from '../library/Chips';
import { ChangesFeed } from '../library/ChangesFeed';
import { LibraryNotice } from '../library/LibraryNotice';
import { PinnedRules } from '../library/PinnedRules';
import { SkillPanel } from '../library/SkillPanel';
import { SkillsTable } from '../library/SkillsTable';
import { useSkillUsage } from '../library/api';
import { useDirectory } from '../library/directory';
import { SKILL_TABS, reaches, tabOfOrigin } from '../library/model';
import type { Destination, SkillTab } from '../library/model';
import { useChanges } from '../library/useChanges';
import { useSkillRows } from '../library/useSkillRows';
import type { SkillRow } from '../library/useSkillRows';

const TAB_LABEL = {
  mine: 'com_skills_tab_mine',
  learned: 'com_skills_tab_learned',
  team: 'com_skills_tab_team',
  product: 'com_skills_tab_product',
  vendored: 'com_skills_tab_vendored',
  changes: 'com_skills_tab_changes',
} as const;

/** `?tab=` as a tab, or the first. */
const tabOf = (value: string | null): SkillTab =>
  (SKILL_TABS as readonly string[]).includes(value ?? '') ? (value as SkillTab) : 'mine';

/**
 * The Skill page on the shared frame (LOR-1059, LOR-1079): title and one line, five origin tabs and Modifiche with its count of what is not seen, the
 * destinations as chips, a gridded list (cards on a phone) with the pinned rules above it, and the skill that is open in a side panel. Which tab,
 * and which skill, are in the address, so a link opens the same page.
 */
export default function SkillsPage({ skillId }: { skillId?: string }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = tabOf(params.get('tab'));
  const [destination, setDestination] = useState<Destination>('everywhere');
  const [searchTerm, setSearchTerm] = useState('');
  const search = useDebounce(searchTerm, 250);
  const [writing, setWriting] = useState(false);
  const [deleting, setDeleting] = useState<SkillRow | null>(null);

  const hasCreate = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });
  const { rows, library, unreachable, isLoading, isReading } = useSkillRows(search);
  const directory = useDirectory();
  const changes = useChanges(library.isSuccess);
  const usage = useSkillUsage(library.isSuccess);
  const { isActive } = useSkillActiveState();
  const canWrite = library.data?.canWrite === true;
  const docked = useMediaQuery(DETAIL_DOCKED_QUERY);

  const counts = useMemo(() => {
    const total: Record<string, number> = {};
    for (const row of rows) {
      const key = tabOfOrigin(row.origin);
      total[key] = (total[key] ?? 0) + 1;
    }
    return total;
  }, [rows]);

  /** A tab's number: what is in it, once every page is read; Modifiche's is what is not seen yet. */
  const countOf = (id: SkillTab): number | null => {
    if (id === 'changes') {
      return changes.unseen > 0 ? changes.unseen : null;
    }
    return unreachable || isReading ? null : (counts[id] ?? 0);
  };
  const tabs: Array<PageTab<SkillTab>> = SKILL_TABS.map((id) => ({
    id,
    label: localize(TAB_LABEL[id]),
    count: countOf(id),
  }));
  const choose = useCallback(
    (next: SkillTab) => {
      const query = new URLSearchParams(params);
      query.set('tab', next);
      query.delete('file');
      setParams(query, { replace: true });
    },
    [params, setParams],
  );
  const inTab = rows
    .filter((row) => unreachable || tabOfOrigin(row.origin) === tab)
    .filter((row) => reaches(row.reach, unreachable ? 'everywhere' : destination));
  const closeDetail = useCallback(
    () => navigate({ pathname: '/skills', search: `?tab=${tab}` }),
    [navigate, tab],
  );
  const openDetail = (row: SkillRow) =>
    navigate({ pathname: `/skills/${row.skill._id}`, search: `?tab=${tab}` });
  const open = rows.find((row) => row.skill._id === skillId);

  const showChanges = tab === 'changes' && !unreachable;
  const empty = !isLoading && !isReading && inTab.length === 0;

  return (
    <PageShell
      width="wide"
      title={localize('com_ui_skills')}
      actions={hasCreate ? <CreateSkillMenu /> : undefined}
    >
      <p className="text-text-secondary text-sm">{localize('com_skills_page_subtitle')}</p>
      <div className="mt-5">
        {unreachable ? (
          <div className="mb-4">
            <LibraryNotice onRetry={() => void library.refetch()} busy={library.isFetching} />
          </div>
        ) : (
          <PageTabs
            tabs={tabs}
            active={tab}
            onChange={choose}
            label={localize('com_skills_tabs_label')}
            idPrefix="skills"
          />
        )}
      </div>
      <div className="flex items-start gap-6">
        <div
          role="tabpanel"
          id={pageTabPanelId('skills', tab)}
          className="flex min-w-0 flex-1 flex-col gap-4"
        >
          {library.isSuccess || unreachable ? (
            <PinnedRules
              active={false}
              proposals={changes.openProposals.length}
              unreachable={unreachable}
              description={localize('com_skills_rules_line')}
              actionLabel={localize('com_skills_rules_open')}
            />
          ) : null}
          {showChanges ? (
            <ChangesFeed
              state={changes}
              directory={directory}
              canWrite={canWrite}
              onOpenLearned={() => choose('learned')}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                {unreachable ? null : (
                  <Chips<Destination>
                    label={localize('com_skills_filter_dest_label')}
                    value={destination}
                    onChange={setDestination}
                    options={[
                      { value: 'everywhere', label: localize('com_skills_filter_dest_everywhere') },
                      { value: 'voices', label: localize('com_skills_filter_dest_voices') },
                      { value: 'agents', label: localize('com_skills_filter_dest_agents') },
                      ...directory.machines.map((machine) => ({
                        value: `machine:${machine.id}` as const,
                        label: machine.name,
                      })),
                    ]}
                  />
                )}
                <label className="relative ml-auto min-w-0 flex-1 sm:max-w-xs">
                  <span className="sr-only">{localize('com_ui_filter_skills_name')}</span>
                  <Search
                    className="text-text-tertiary pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                    aria-hidden="true"
                  />
                  <Input
                    type="search"
                    value={searchTerm}
                    onChange={(event) => setSearchTerm(event.target.value)}
                    placeholder={localize('com_ui_filter_skills_name')}
                    maxLength={100}
                    className="bg-surface-secondary h-11 rounded-xl pl-9"
                  />
                </label>
              </div>
              {isLoading ? <Loading label={localize('com_ui_loading')} /> : null}
              {empty ? (
                <SkillState
                  title={
                    destination !== 'everywhere' || search !== ''
                      ? localize('com_skills_filter_none')
                      : localize('com_skills_empty_tab')
                  }
                  actionLabel={
                    hasCreate && tab === 'mine' && search === '' && destination === 'everywhere'
                      ? localize('com_ui_skill_write_instructions')
                      : undefined
                  }
                  onAction={() => setWriting(true)}
                />
              ) : null}
              {inTab.length > 0 ? (
                <SkillsTable
                  rows={inTab}
                  activeId={skillId}
                  directory={directory}
                  usage={usage.data}
                  canWrite={canWrite}
                  compact={skillId != null && docked}
                  isPaused={(row) => !isActive(row.skill)}
                  onOpen={openDetail}
                  onEdit={(row) => navigate({ pathname: `/skills/${row.skill._id}/edit` })}
                  onDelete={setDeleting}
                />
              ) : null}
            </>
          )}
        </div>
        {skillId ? (
          <DetailPanel label={open?.skill.name ?? localize('com_ui_skills')} onClose={closeDetail}>
            <SkillPanel skillId={skillId} onGone={closeDetail} />
          </DetailPanel>
        ) : null}
      </div>
      <CreateSkillDialog isOpen={writing} setIsOpen={setWriting} />
      {deleting ? (
        <DeleteSkillDialog
          skillId={deleting.skill._id}
          skillName={deleting.skill.name}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            if (deleting.skill._id === skillId) {
              closeDetail();
            }
          }}
        />
      ) : null}
    </PageShell>
  );
}
