/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The ledger as a grid: a totals band over a table of one row per group, tokens and cost side by side. Visible column
 * rules and a stronger rule under the header; numbers right-aligned in tabular numerals; money in the locale's own format (the
 * ledger stores US dollars, shown as such, never converted). A group whose rows are all of a plan the person already pays for is
 * labelled "would have cost": its figure is what the same tokens cost on an API key, not what was billed.
 */
import { useId } from 'react';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatNumber, formatUsd } from '~/utils';
import { cacheTotal, tokenTotal } from './model';
import type { UsageGroup, UsageGroupBy, UsageReport, UsageSums } from './model';

const GROUP_NAMES: Record<UsageGroupBy, TranslationKeys> = {
  person: 'com_ui_usage_group_person',
  voice: 'com_ui_usage_group_voice',
  model: 'com_ui_usage_group_model',
  provider: 'com_ui_usage_group_provider',
  project: 'com_ui_usage_group_project',
  conversation: 'com_ui_usage_group_conversation',
  job: 'com_ui_usage_group_job',
  day: 'com_ui_usage_group_day',
};

export const groupName = (groupBy: UsageGroupBy): TranslationKeys => GROUP_NAMES[groupBy];

const CELL = 'whitespace-nowrap border-l border-border-light px-3 py-2.5 text-right tabular-nums';
const HEAD =
  'whitespace-nowrap border-l border-border-light px-3 py-2 text-right text-xs font-semibold text-text-secondary';

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="border-border-light flex min-w-0 flex-col gap-0.5 px-4 py-3 sm:[&:not(:first-child)]:border-l">
      <dt className="text-text-secondary text-xs font-medium">{label}</dt>
      <dd className="text-text-primary text-lg font-semibold tabular-nums">{value}</dd>
      {note != null ? <dd className="text-text-secondary text-xs">{note}</dd> : null}
    </div>
  );
}

/** The band over the table: what was billed, what plans would have cost, the tokens. */
export function UsageTotals({ totals, lang }: { totals: UsageSums; lang?: string }) {
  const localize = useLocalize();
  return (
    <dl
      data-testid="usage-totals"
      aria-label={localize('com_ui_usage_totals_title')}
      className="divide-border-light border-border-light mb-4 grid grid-cols-1 divide-y rounded-lg border sm:grid-cols-3 sm:divide-y-0"
    >
      <Stat
        label={localize('com_ui_usage_total_spent')}
        value={formatUsd(totals.billableCostUsd, lang)}
        note={
          totals.ownKeyCostUsd
            ? localize('com_ui_usage_plus_own_key', {
                amount: formatUsd(totals.ownKeyCostUsd, lang),
              })
            : undefined
        }
      />
      <Stat
        label={localize('com_ui_usage_total_would')}
        value={formatUsd(totals.subscriptionCostUsd, lang)}
        note={localize('com_ui_usage_would_have_cost')}
      />
      <Stat
        label={localize('com_ui_usage_total_tokens')}
        value={formatNumber(tokenTotal(totals.tokens), lang)}
        note={localize('com_ui_usage_tokens_split', {
          input: formatNumber(totals.tokens.input, lang),
          output: formatNumber(totals.tokens.output, lang),
        })}
      />
    </dl>
  );
}

/**
 * What a row's cost cell says: a billed amount, or what a plan's tokens would have cost, with the words that tell them apart, and,
 * where coding agents are part of it, how much of that they spent (a conversation's agents are counted here as the composer's chip
 * counts them: one aggregation computes both).
 */
function CostCell({ group, lang }: { group: UsageSums; lang?: string }) {
  const localize = useLocalize();
  const agentPlan = group.agentSubscriptionCostUsd;
  const agentSpent = Math.max(0, group.agentCostUsd - agentPlan);
  /** Money charged first, then what a plan would have cost: an agents' share that is all plan says only the latter. */
  const agentText =
    agentSpent > 0
      ? [
          localize('com_ui_usage_of_which_agents', { amount: formatUsd(agentSpent, lang) }),
          agentPlan > 0
            ? localize('com_ui_usage_plus_would', { amount: formatUsd(agentPlan, lang) })
            : '',
        ]
          .filter(Boolean)
          .join(' ')
      : `${localize('com_ui_usage_of_which_agents', { amount: formatUsd(agentPlan, lang) })} ${localize('com_ui_usage_would_have_cost')}`;
  const agents =
    group.agentCostUsd > 0 ? (
      <span className="text-text-secondary block text-xs font-normal" data-testid="usage-agents">
        {agentText}
      </span>
    ) : null;
  if (group.subscription) {
    return (
      <>
        <span className="text-text-secondary block whitespace-nowrap">
          {formatUsd(group.costUsd, lang)}
        </span>
        <span className="text-text-secondary block text-xs font-normal">
          {localize('com_ui_usage_would_have_cost')}
        </span>
        {agents}
      </>
    );
  }
  return (
    <>
      <span className="text-text-primary block whitespace-nowrap">
        {formatUsd(group.billableCostUsd, lang)}
      </span>
      {group.subscriptionCostUsd > 0 ? (
        <span className="text-text-secondary block text-xs font-normal">
          {localize('com_ui_usage_plus_would', {
            amount: formatUsd(group.subscriptionCostUsd, lang),
          })}
        </span>
      ) : null}
      {group.ownKeyCostUsd ? (
        <span className="text-text-secondary block text-xs font-normal">
          {localize('com_ui_usage_plus_own_key', {
            amount: formatUsd(group.ownKeyCostUsd, lang),
          })}
        </span>
      ) : null}
      {agents}
    </>
  );
}

/** The keys of the `job` grouping: a chat turn, or the work a service did for one. */
const JOB_NAMES: Record<string, TranslationKeys> = {
  'agent-draft': 'com_ui_usage_job_agent_draft',
  chat: 'com_ui_usage_job_chat',
  memory: 'com_ui_usage_job_memory',
  skills: 'com_ui_usage_job_skills',
  research: 'com_ui_usage_job_research',
  initiative: 'com_ui_usage_job_initiative',
  trial: 'com_ui_usage_job_trial',
};

/** What the head groups an agent's trial under where rows are named by agent or by chat: a trial is no chat. */
const TRIAL_KEY = 'agent-trial';

function rowName(
  group: UsageGroup,
  groupBy: UsageGroupBy,
  localize: ReturnType<typeof useLocalize>,
): string {
  const job = groupBy === 'job' ? JOB_NAMES[group.key ?? ''] : undefined;
  if (job != null) {
    return localize(job);
  }
  if ((groupBy === 'voice' || groupBy === 'conversation') && group.key === TRIAL_KEY) {
    return localize('com_ui_usage_job_trial');
  }
  /** A row with no person is one whose person is not known: the installation's. */
  if (groupBy === 'person' && group.key == null) {
    return localize('com_ui_usage_installation');
  }
  return group.label ?? group.key ?? localize('com_ui_usage_unknown');
}

export default function UsageLedger({ report, lang }: { report: UsageReport; lang?: string }) {
  const localize = useLocalize();
  const captionId = useId();
  const group = localize(groupName(report.groupBy));
  return (
    <div>
      <UsageTotals totals={report.totals} lang={lang} />
      {/* A region that scrolls sideways on a phone is reachable and named for the keyboard and a screen reader. */}
      <div
        role="region"
        aria-labelledby={captionId}
        tabIndex={0}
        className="border-border-light focus-visible:outline-text-primary overflow-x-auto rounded-lg border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        <table
          aria-labelledby={captionId}
          className="w-full border-collapse text-sm"
          data-testid="usage-table"
        >
          <caption id={captionId} className="sr-only">
            {localize('com_ui_usage_table_caption', { group: group.toLocaleLowerCase(lang) })}
          </caption>
          <thead>
            <tr className="border-border-xheavy border-b-2">
              <th
                scope="col"
                className="text-text-secondary px-3 py-2 text-left text-xs font-semibold"
              >
                {group}
              </th>
              <th scope="col" className={cn(HEAD, 'sm:hidden')}>
                {localize('com_ui_usage_col_tokens')}
              </th>
              <th scope="col" className={cn(HEAD, 'hidden sm:table-cell')}>
                {localize('com_ui_usage_col_input')}
              </th>
              <th scope="col" className={cn(HEAD, 'hidden sm:table-cell')}>
                {localize('com_ui_usage_col_output')}
              </th>
              <th scope="col" className={cn(HEAD, 'hidden sm:table-cell')}>
                {localize('com_ui_usage_col_cache')}
              </th>
              <th scope="col" className={HEAD}>
                {localize('com_ui_usage_col_cost')}
              </th>
            </tr>
          </thead>
          <tbody className="divide-border-light divide-y">
            {report.groups.map((g) => (
              <tr
                key={g.key ?? '(none)'}
                className="hover:bg-surface-hover motion-safe:duration-theme-fast motion-safe:transition-colors"
              >
                <th
                  scope="row"
                  className={cn(
                    'text-text-primary min-w-24 px-3 py-2.5 text-left font-medium break-words',
                    report.groupBy === 'day' && 'whitespace-nowrap',
                  )}
                >
                  {rowName(g, report.groupBy, localize)}
                </th>
                <td className={cn(CELL, 'sm:hidden')}>
                  {formatNumber(tokenTotal(g.tokens), lang)}
                </td>
                <td className={cn(CELL, 'hidden sm:table-cell')}>
                  {formatNumber(g.tokens.input, lang)}
                </td>
                <td className={cn(CELL, 'hidden sm:table-cell')}>
                  {formatNumber(g.tokens.output, lang)}
                </td>
                <td className={cn(CELL, 'text-text-secondary hidden sm:table-cell')}>
                  {formatNumber(cacheTotal(g.tokens), lang)}
                </td>
                <td className={cn(CELL, 'font-medium whitespace-normal')}>
                  <CostCell group={g} lang={lang} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
