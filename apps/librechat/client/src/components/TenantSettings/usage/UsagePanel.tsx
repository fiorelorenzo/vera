/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The ledger with its two choices: a period as a segmented control (7 days, 30 days, this month, custom) and what to
 * group by. The administrator's Usage area (`scope: 'all'`, grouped by person among the rest) and a person's own "My usage" view
 * (`scope: 'own'`) are this one component; which rows come back is the head's decision, so a member's panel can ask for no more.
 * States: loading, an error with a retry, and a guided empty state.
 */
import { useGetStartupConfig } from '~/data-provider';
import { useState } from 'react';
import { MessageSquarePlus, ReceiptText } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { ChoiceList, Segmented } from '../Choices';
import { Callout } from '../ui';
import UsageLedger, { groupName } from './UsageLedger';
import { GROUPINGS, OWN_GROUPINGS, PERIODS, periodRange } from './model';
import type { Period, PeriodId, UsageGroupBy } from './model';
import { useUsageReport } from './useUsage';

/** What an empty ledger says, naming the first agent where the person holds it. */
const EMPTY_TEXT: Record<'own' | 'all', Record<'named' | 'unnamed', TranslationKeys>> = {
  all: { named: 'com_ui_usage_empty_all', unnamed: 'com_ui_usage_empty_all_unnamed' },
  own: { named: 'com_ui_usage_empty_own', unnamed: 'com_ui_usage_empty_own_unnamed' },
};

const PERIOD_NAMES: Record<PeriodId, TranslationKeys> = {
  '7d': 'com_ui_usage_period_7d',
  '30d': 'com_ui_usage_period_30d',
  month: 'com_ui_usage_period_month',
  custom: 'com_ui_usage_period_custom',
};

const FIELD =
  'h-11 rounded-lg border border-border-medium bg-surface-secondary px-3 text-sm text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-primary';

export default function UsagePanel({
  scope,
  lang,
  defaultGroupBy,
}: {
  scope: 'own' | 'all';
  lang?: string;
  defaultGroupBy: UsageGroupBy;
}) {
  const localize = useLocalize();
  const name = useGetStartupConfig().data?.firstAgentName;
  const [period, setPeriod] = useState<Period>({ id: '30d', from: '', to: '' });
  const [groupBy, setGroupBy] = useState<UsageGroupBy>(defaultGroupBy);
  const range = periodRange(period, Date.now());
  const report = useUsageReport({
    from: range?.from ?? null,
    to: range?.to ?? null,
    groupBy,
    scope,
  });
  const groupings = scope === 'all' ? GROUPINGS : OWN_GROUPINGS;
  const customInvalid =
    period.id === 'custom' && range == null && period.from !== '' && period.to !== '';

  const body = () => {
    if (range == null) {
      return null;
    }
    if (report.isError) {
      return (
        <div className="flex flex-col gap-3">
          <Callout tone="error" role="alert">
            {localize('com_ui_usage_error')}
          </Callout>
          <div>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => report.refetch()}
            >
              {localize('com_ui_retry')}
            </Button>
          </div>
        </div>
      );
    }
    if (report.data == null) {
      return (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_ui_loading')}
        </p>
      );
    }
    if (report.data.groups.length === 0) {
      return (
        <EmptyState
          icon={ReceiptText}
          title={localize('com_ui_usage_empty_title')}
          description={localize(EMPTY_TEXT[scope][name ? 'named' : 'unnamed'], { name })}
          action={
            <a
              href="/c/new"
              className="border-border-medium hover:bg-surface-hover focus-visible:outline-text-primary inline-flex min-h-11 items-center gap-2 rounded-lg border px-4 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
              {localize('com_ui_usage_empty_open')}
            </a>
          }
        />
      );
    }
    return <UsageLedger report={report.data} lang={lang} />;
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <Segmented
          label={localize('com_ui_usage_period_label')}
          value={period.id}
          onChange={(id) => setPeriod({ ...period, id: id as PeriodId })}
          options={PERIODS.map((id) => ({ value: id, label: localize(PERIOD_NAMES[id]) }))}
        />
        {period.id === 'custom' ? (
          <div className="flex flex-wrap items-end gap-3">
            {(['from', 'to'] as const).map((edge) => (
              <label key={edge} className="flex flex-col gap-1 text-sm font-medium">
                {localize(edge === 'from' ? 'com_ui_usage_custom_from' : 'com_ui_usage_custom_to')}
                <input
                  type="date"
                  value={period[edge]}
                  aria-invalid={customInvalid}
                  onChange={(event) => setPeriod({ ...period, [edge]: event.target.value })}
                  className={cn(FIELD, 'min-w-44')}
                />
              </label>
            ))}
          </div>
        ) : null}
        {customInvalid ? (
          <p role="alert" className="text-status-error text-sm">
            {localize('com_ui_usage_custom_invalid')}
          </p>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <span id="usage-group-label" className="text-sm font-medium">
            {localize('com_ui_usage_group_label')}
          </span>
          <ChoiceList
            variant="chips"
            label={localize('com_ui_usage_group_label')}
            labelledBy="usage-group-label"
            value={groupBy}
            onChange={(value) => setGroupBy(value as UsageGroupBy)}
            options={groupings.map((id) => ({ value: id, label: localize(groupName(id)) }))}
          />
        </div>
      </div>
      {period.id === 'custom' && range == null && !customInvalid ? (
        <Callout tone="info">{localize('com_ui_usage_custom_pick')}</Callout>
      ) : null}
      {body()}
    </div>
  );
}
