import { useEffect, useId, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatNumber } from '~/utils';
import { Callout } from '~/components/TenantSettings/ui';
import { Loading } from '~/components/Loading';
import SkillState from '~/components/Skills/display/SkillState';
import { ProposalCard } from './ProposalCard';
import { TextEditor } from './TextEditor';
import { useDirectory } from './directory';
import { useDecide, useLibraryState, useNotes, useProposals, useRules } from './api';
import { LibraryNotice } from './LibraryNotice';
import { RULE_FILES } from './model';
import type { RuleFile } from './model';

export const FILE_TAB: Record<RuleFile, TranslationKeys> = {
  profile: 'com_skills_rules_tab_profile',
  rules: 'com_skills_rules_tab_rules',
  writing: 'com_skills_rules_tab_writing',
};

type TabSpec = { id: string; label: string; badge?: number };

export function Tabs({
  label,
  tabs,
  value,
  onChange,
  panelId,
}: {
  label: string;
  tabs: TabSpec[];
  value: string;
  onChange: (id: string) => void;
  panelId: string;
}) {
  const localize = useLocalize();
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') {
      return;
    }
    const step = event.key === 'ArrowRight' ? 1 : -1;
    event.preventDefault();
    const next = tabs[(index + step + tabs.length) % tabs.length];
    onChange(next.id);
    document.getElementById(`${panelId}-tab-${next.id}`)?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={label}
      className="border-border-light -mx-1 flex gap-1 overflow-x-auto border-b px-1"
    >
      {tabs.map((tab, index) => {
        const on = tab.id === value;
        return (
          <button
            key={tab.id}
            id={`${panelId}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={on}
            aria-label={
              tab.badge && tab.badge > 0
                ? localize('com_skills_rules_tab_with_count', { tab: tab.label, total: tab.badge })
                : undefined
            }
            aria-controls={panelId}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => move(event, index)}
            className={cn(
              '-mb-px flex min-h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-sm font-medium',
              'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2',
              on
                ? 'border-text-primary text-text-primary'
                : 'text-text-secondary hover:text-text-primary border-transparent',
            )}
          >
            {tab.label}
            {tab.badge && tab.badge > 0 ? (
              <span
                aria-hidden="true"
                className="border-status-warning-border bg-status-warning-subtle text-status-warning rounded-md border px-1.5 text-xs"
              >
                {tab.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The always-on rules, in the Skills page's main pane when its pinned entry is chosen (docs/develop/decisions.md, 2026-11-20): how much
 * of the budget the always-on text uses, then tabs for the agents' proposals, the three rules files and each machine's notes.
 */
export default function RulesView() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const panelId = useId();
  const [params, setParams] = useSearchParams();
  const { state, library } = useLibraryState();
  const ready = library.isSuccess;
  const rules = useRules(ready);
  const open = useProposals('open', ready);
  const directory = useDirectory();
  const decide = useDecide();

  const openProposals = open.data?.proposals ?? [];
  // Where the person lands: on the proposals when some wait, else on the rules. Kept once chosen, so deciding the last proposal does not move them.
  const [landed, setLanded] = useState<string | null>(null);
  useEffect(() => {
    if (landed === null && open.isSuccess) {
      setLanded(openProposals.length > 0 ? 'proposals' : 'rules');
    }
  }, [landed, open.isSuccess, openProposals.length]);
  const tabs: TabSpec[] = useMemo(
    () => [
      {
        id: 'proposals',
        label: localize('com_skills_rules_tab_proposals'),
        badge: openProposals.length,
      },
      ...RULE_FILES.map((file) => ({ id: file, label: localize(FILE_TAB[file]) })),
      ...directory.machines.map((machine) => ({
        id: `machine:${machine.id}`,
        label: localize('com_skills_rules_notes_of', { machine: machine.name }),
      })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [openProposals.length, directory.machines, lang],
  );

  if (state === 'loading') {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (state === 'unreachable') {
    return (
      <article
        className="flex min-w-0 flex-col gap-3"
        aria-label={localize('com_skills_rules_title')}
      >
        <div role="alert">
          <LibraryNotice
            text="com_skills_service_down_rules"
            busy={library.isFetching}
            onRetry={() => void library.refetch()}
          />
        </div>
      </article>
    );
  }
  if (state === 'off') {
    return (
      <SkillState
        variant="error"
        title={localize('com_skills_rules_off')}
        description={localize('com_skills_rules_off_description')}
      />
    );
  }

  const canWrite = library.data?.canWrite === true;
  const asked = params.get('tab');
  const tab = tabs.some((candidate) => candidate.id === asked)
    ? (asked as string)
    : (landed ?? 'proposals');
  const choose = (id: string) => {
    const next = new URLSearchParams(params);
    next.set('tab', id);
    setParams(next, { replace: true });
  };

  const used = rules.data?.tokens;
  const limit = rules.data?.limit;

  const panel = () => {
    if (tab === 'proposals') {
      if (open.isLoading) {
        return (
          <p role="status" className="text-text-secondary text-sm">
            {localize('com_ui_loading')}
          </p>
        );
      }
      if (open.isError) {
        return <Callout tone="error">{localize('com_skills_rules_unavailable')}</Callout>;
      }
      if (openProposals.length === 0) {
        return (
          <p className="text-text-secondary text-sm">{localize('com_skills_proposals_empty')}</p>
        );
      }
      return (
        <div className="flex flex-col gap-3">
          {openProposals.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={proposal}
              directory={directory}
              canDecide={canWrite}
              busy={decide.isLoading}
              error={decide.variables?.id === proposal.id ? decide.error : null}
              onDecide={(decision) => decide.mutate({ id: proposal.id, decision })}
            />
          ))}
        </div>
      );
    }
    if (tab.startsWith('machine:')) {
      return (
        <MachineNotes
          key={tab}
          machine={tab.slice('machine:'.length)}
          canWrite={canWrite}
          directory={directory}
        />
      );
    }
    const file = tab as RuleFile;
    return (
      <TextEditor
        key={file}
        label={localize(FILE_TAB[file])}
        text={rules.data?.files[file]}
        loading={rules.isLoading}
        failed={rules.isError}
        canWrite={canWrite}
        savePath={`/rules/${file}.md`}
        historyFile={`rules/${file}.md`}
        directory={directory}
        hint={localize('com_skills_rules_save_hint')}
      />
    );
  };

  return (
    <article
      className="flex min-w-0 flex-col gap-3"
      aria-label={localize('com_skills_rules_title')}
    >
      <header>
        <p className="text-text-secondary text-sm">
          {localize('com_skills_rules_who_reads')}
          {used !== undefined && limit !== undefined
            ? ` · ${localize('com_skills_rules_budget', { used: formatNumber(used, lang), limit: formatNumber(limit, lang) })}`
            : ''}
        </p>
        {used !== undefined && limit !== undefined && limit > 0 ? (
          <div
            role="meter"
            aria-label={localize('com_skills_rules_budget_label')}
            aria-valuemin={0}
            aria-valuemax={limit}
            aria-valuenow={Math.min(used, limit)}
            className="bg-surface-tertiary mt-2 h-1.5 max-w-sm overflow-hidden rounded-full"
          >
            <div
              className={cn('h-full', used / limit > 0.9 ? 'bg-status-warning' : 'bg-text-primary')}
              style={{ width: `${Math.min(100, Math.round((used / limit) * 100))}%` }}
            />
          </div>
        ) : null}
      </header>
      <Tabs
        label={localize('com_skills_rules_title')}
        tabs={tabs}
        value={tab}
        onChange={choose}
        panelId={panelId}
      />
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-${tab}`}
        className="min-w-0"
      >
        {panel()}
      </div>
    </article>
  );
}

/** One machine's notes: what the coding agents on that machine read in every session, and nothing else does. */
function MachineNotes({
  machine,
  canWrite,
  directory,
}: {
  machine: string;
  canWrite: boolean;
  directory: ReturnType<typeof useDirectory>;
}) {
  const localize = useLocalize();
  const notes = useNotes(machine);
  const name = directory.machineName(machine);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-text-secondary text-xs">
        {localize('com_skills_rules_notes_help', { machine: name })}
      </p>
      <TextEditor
        label={localize('com_skills_rules_notes_of', { machine: name })}
        text={notes.data?.text}
        loading={notes.isLoading}
        failed={notes.isError}
        canWrite={canWrite}
        savePath={`/machines/${machine}/notes`}
        historyFile={`machines/${machine}/notes.md`}
        directory={directory}
        hint={localize('com_skills_rules_notes_save_hint', { machine: name })}
      />
    </div>
  );
}
