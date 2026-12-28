/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * Chat pianificate as a page of the left rail on the shared frame (2026-12-01, scheduled chats): the person's schedules as a table (name,
 * voice, cadence, next run as a time, last outcome, the switch as the row's action and a three-dot menu), the form in a 720 px side panel, and per
 * schedule its last ten runs with their outcome, how long they took, the reason of a failure and the chat they left. Results nobody has opened carry
 * a dot here and a count on the rail's icon. A voice never creates a schedule by itself: the form opens empty, or prefilled from a person's own
 * message (Rendi ricorrente), and only the person saves it.
 */
import GuideHelp from '~/components/Guide/GuideHelp';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Button } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import { Loading } from '~/components/Loading';
import { PageShell, PageTabs, pageTabPanelId, usePagePhone } from '~/components/PageShell';
import type { PageTab } from '~/components/PageShell';
import { Grid } from '~/components/TenantSettings/models/Grid';
import { useSchedulesQuery } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';
import { cn } from '~/utils';
import RecentRuns from './RecentRuns';
import ScheduleEmptyState from './ScheduleEmptyState';
import ScheduleFormPanel from './ScheduleFormPanel';
import type { SchedulePrefill } from './ScheduleFormPanel';
import ScheduleRow from './ScheduleRow';
import { useChatProjectNames } from './useScheduleProjects';
import useRunSync from './useRunSync';

type TabId = 'schedules' | 'runs';
type Filter = 'all' | 'active' | 'failing';

const CHIP =
  'inline-flex h-11 items-center gap-2 rounded-lg border px-3 text-sm text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-primary md:h-9';

/** What the form is open for: a new schedule (empty, or prefilled from a message), or one being edited. */
type Open = { schedule?: TSchedule; prefill?: SchedulePrefill };

/** A schedule that needs a look: its last run failed, or it switched itself off. */
const isFailing = (schedule: TSchedule): boolean =>
  schedule.lastRun?.status === 'error' || schedule.disabledReason != null;

export default function SchedulesView() {
  const localize = useLocalize();
  const phone = usePagePhone();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const { data, dataUpdatedAt, isLoading, isError, refetch } = useSchedulesQuery();
  /** The list refreshes itself; the sidebar cannot, so the chat a run just produced is read out of the same poll. */
  useRunSync(data?.schedules, dataUpdatedAt);
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<Open | null>(null);

  const schedules = useMemo(() => data?.schedules ?? [], [data]);
  const maxPerUser = data?.limits.maxPerUser;
  const atLimit = maxPerUser !== undefined && schedules.length >= maxPerUser;
  const projectNames = useChatProjectNames(
    schedules.some((schedule) => schedule.chatProjectId != null),
  );

  // Rendi ricorrente hands over the voice and the words in the navigation state; the form opens on them once and the state is dropped, so a reload does not reopen it.
  useEffect(() => {
    const prefill = (location.state as { prefill?: SchedulePrefill } | null)?.prefill;
    if (prefill == null) {
      return;
    }
    setOpen({ prefill });
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [location.state, location.pathname, location.search, navigate]);

  const tab: TabId = params.get('tab') === 'runs' ? 'runs' : 'schedules';
  const chooseTab = (next: TabId, scheduleId?: string) =>
    setParams(
      (current) => {
        const kept = new URLSearchParams(current);
        if (next === 'runs') {
          kept.set('tab', 'runs');
          if (scheduleId != null) {
            kept.set('schedule', scheduleId);
          }
        } else {
          kept.delete('tab');
          kept.delete('schedule');
        }
        return kept;
      },
      { replace: true },
    );
  const unseenTotal = schedules.reduce((sum, schedule) => sum + (schedule.unseenRuns ?? 0), 0);
  const tabs: PageTab<TabId>[] = [
    { id: 'schedules', label: localize('com_ui_schedules_tab_list'), count: schedules.length },
    {
      id: 'runs',
      label: localize('com_ui_schedules_tab_runs'),
      count: unseenTotal > 0 ? unseenTotal : null,
    },
  ];

  const counts: Record<Filter, number> = {
    all: schedules.length,
    active: schedules.filter((schedule) => schedule.enabled).length,
    failing: schedules.filter(isFailing).length,
  };
  const shown = schedules.filter(
    (schedule) =>
      filter === 'all' || (filter === 'active' ? schedule.enabled : isFailing(schedule)),
  );

  const create = () => setOpen({});
  const empty = !isLoading && !isError && schedules.length === 0;

  let body;
  if (isLoading) {
    body = <Loading label={localize('com_ui_schedules_loading')} />;
  } else if (isError) {
    body = <ScheduleEmptyState isError onRetry={() => refetch()} />;
  } else if (empty) {
    body = <ScheduleEmptyState onCreate={canCreate ? create : undefined} />;
  } else if (tab === 'runs') {
    body = (
      <RecentRuns
        schedules={schedules}
        selectedId={params.get('schedule')}
        onSelect={(id) => chooseTab('runs', id)}
      />
    );
  } else {
    body = (
      <>
        <div
          role="group"
          aria-label={localize('com_ui_schedules_filter')}
          className="mb-4 flex flex-wrap gap-2"
        >
          {(['all', 'active', 'failing'] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={filter === name}
              data-testid={`schedules-filter-${name}`}
              onClick={() => setFilter(name)}
              className={cn(
                CHIP,
                filter === name
                  ? 'border-border-heavy bg-surface-active-alt'
                  : 'border-border-medium bg-presentation hover:bg-surface-hover',
              )}
            >
              {localize(`com_ui_schedules_filter_${name}`)}
              <span className="font-semibold tabular-nums">{counts[name]}</span>
            </button>
          ))}
        </div>
        {shown.length === 0 ? (
          <p className="bg-surface-secondary text-text-secondary rounded-lg px-4 py-6 text-sm">
            {localize('com_ui_schedules_filter_none')}
          </p>
        ) : (
          <Grid
            label={localize('com_ui_schedules')}
            columns="schedules"
            testId="schedules-table"
            headers={[
              { id: 'name', label: localize('com_ui_name') },
              { id: 'voice', label: localize('com_ui_schedule_voice') },
              { id: 'when', label: localize('com_ui_schedule_when') },
              { id: 'next', label: localize('com_ui_schedule_next') },
              { id: 'outcome', label: localize('com_ui_schedule_last_outcome') },
              { id: 'on', label: localize('com_ui_schedule_enabled') },
            ]}
          >
            {shown.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                schedule={schedule}
                consentEnabled={data?.limits.mcpConsent === true}
                projectName={
                  schedule.chatProjectId != null
                    ? (projectNames.get(schedule.chatProjectId) ?? schedule.chatProjectId)
                    : null
                }
                onEdit={(target) => setOpen({ schedule: target })}
                onOpenRuns={(target) => chooseTab('runs', target.id)}
              />
            ))}
          </Grid>
        )}
        {maxPerUser !== undefined ? (
          <p className="text-text-secondary mt-3 text-xs">
            {localize('com_ui_schedules_used', { used: schedules.length, max: maxPerUser })}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <PageShell
      title={localize('com_ui_schedules')}
      width="wide"
      actions={
        <>
          {canCreate ? (
            <Button
              type="button"
              size={phone ? 'icon' : undefined}
              className="min-h-11 min-w-11"
              aria-label={localize('com_ui_schedule_new')}
              disabled={atLimit || isError || isLoading}
              onClick={create}
            >
              <Plus className="size-4" aria-hidden="true" />
              {phone ? null : localize('com_ui_schedule_new')}
            </Button>
          ) : null}
          <GuideHelp place="schedules" />
        </>
      }
    >
      <p className="text-text-secondary mb-5 text-sm">{localize('com_ui_schedules_intro')}</p>
      {!isLoading && !isError && !empty ? (
        <PageTabs
          tabs={tabs}
          active={tab}
          onChange={(next) => chooseTab(next)}
          label={localize('com_ui_schedules')}
          idPrefix="schedules"
        />
      ) : null}
      <div
        role={empty || isLoading || isError ? undefined : 'tabpanel'}
        id={pageTabPanelId('schedules', tab)}
      >
        {body}
      </div>
      {open != null ? (
        <ScheduleFormPanel
          open
          onOpenChange={(next) => {
            if (!next) {
              setOpen(null);
            }
          }}
          schedule={open.schedule}
          prefill={open.prefill}
        />
      ) : null}
    </PageShell>
  );
}
