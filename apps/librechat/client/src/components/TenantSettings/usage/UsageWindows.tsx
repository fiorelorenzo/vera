/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The limit windows as bars (LOR-706): each plan's 5-hour and weekly window and each person's allowance, how much is used and when
 * it resets. A bar is a colour, an icon and a sentence, never only one: success under the first alert threshold, warning at it,
 * error at the second. The same thresholds the host's guard alerts at, so the bar and the notification agree. Nothing here stops
 * anything: a full window is a fact the page states.
 */
import { useId } from 'react';
import { CircleCheck, Gauge, OctagonAlert, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import type { Service } from '../models/kinds';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { Callout, card } from '../ui';
import { formatReset, percentOf, windowState } from './model';
import type { WindowLimit, WindowReading, WindowState } from './model';
import { useUsageWindows } from './useUsage';

export const STATES: Record<
  WindowState,
  { Icon: LucideIcon; text: string; bar: string; label: TranslationKeys }
> = {
  ok: {
    Icon: CircleCheck,
    text: 'text-status-success',
    bar: 'bg-status-success',
    label: 'com_ui_usage_state_ok',
  },
  warning: {
    Icon: TriangleAlert,
    text: 'text-status-warning',
    bar: 'bg-status-warning',
    label: 'com_ui_usage_state_warning',
  },
  error: {
    Icon: OctagonAlert,
    text: 'text-status-error',
    bar: 'bg-status-error',
    label: 'com_ui_usage_state_error',
  },
};

export const WINDOW_NAMES: Record<string, TranslationKeys> = {
  '5h': 'com_ui_usage_window_5h',
  '7d': 'com_ui_usage_window_7d',
  '30d': 'com_ui_usage_window_30d',
  extra: 'com_ui_usage_window_extra',
  budget: 'com_ui_usage_window_budget',
};

const KIND_NAMES: Record<string, TranslationKeys> = {
  'omp-gateway': 'com_ui_usage_kind_omp',
  'api-key': 'com_ui_usage_kind_api_key',
};

/** A plan account's reading is named by its plan and its own label: "Claude plan · work account". */
export const SERVICE_NAMES: Record<Service, TranslationKeys> = {
  claude: 'com_tenant_settings_models_service_claude',
  codex: 'com_tenant_settings_models_service_codex',
};

export function LimitBar({
  limit,
  alerts,
  lang,
  now,
  compact = false,
}: {
  limit: WindowLimit;
  alerts: number[];
  lang?: string;
  now: number;
  /** A table cell's bar: tighter, with the reset time on the line of the name. */
  compact?: boolean;
}) {
  const localize = useLocalize();
  const nameId = useId();
  const percent = percentOf(limit.usedFraction);
  const state = STATES[windowState(limit.usedFraction, alerts)];
  const reset = formatReset(limit.resetsAt, now, lang);
  const name = WINDOW_NAMES[limit.id];
  const family = /^7d:(.+)$/.exec(limit.id)?.[1];
  const familyLabel =
    family != null ? `${localize('com_ui_usage_window_7d')} · ${family}` : limit.id;
  const label = name ? localize(name) : familyLabel;
  return (
    <li className={cn('flex flex-col', compact ? 'gap-1 py-1.5' : 'gap-1.5 py-3')}>
      <div
        className={cn(
          'flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5',
          compact ? 'text-xs' : 'text-sm',
        )}
      >
        <span id={nameId} className="text-text-primary font-medium">
          {label}
        </span>
        <span className={cn('flex items-center gap-1.5', state.text)}>
          <state.Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">{localize('com_ui_usage_used', { percent })}</span>
          <span className="text-text-secondary">· {localize(state.label)}</span>
        </span>
      </div>
      <div
        role="meter"
        aria-labelledby={nameId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${localize('com_ui_usage_used', { percent })}, ${localize(state.label)}`}
        className={cn(
          'bg-surface-tertiary relative overflow-hidden rounded-full',
          compact ? 'h-1.5' : 'h-2',
        )}
      >
        <div
          className={cn(
            'motion-safe:duration-theme-fast h-full rounded-full motion-safe:transition-[width]',
            state.bar,
          )}
          style={{ width: `${percent}%` }}
        />
        {alerts.map((threshold) => (
          <span
            key={threshold}
            aria-hidden="true"
            className="bg-border-heavy absolute inset-y-0 w-px"
            style={{ left: `${percentOf(threshold)}%` }}
          />
        ))}
      </div>
      <p className="text-text-secondary text-xs">
        {reset !== ''
          ? localize('com_ui_usage_resets', { when: reset })
          : localize('com_ui_usage_no_reset')}
      </p>
    </li>
  );
}

function ReadingRow({
  reading,
  alerts,
  lang,
  now,
}: {
  reading: WindowReading;
  alerts: number[];
  lang?: string;
  now: number;
}) {
  const localize = useLocalize();
  const service =
    reading.service === 'claude' || reading.service === 'codex' ? reading.service : null;
  let kind: string = reading.providerId;
  if (reading.kind === 'subscription') {
    kind = localize(service ? SERVICE_NAMES[service] : 'com_ui_usage_kind_subscription');
  } else if (KIND_NAMES[reading.kind]) {
    kind = localize(KIND_NAMES[reading.kind]);
  }
  const account = reading.kind === 'subscription' ? (reading.accountLabel ?? null) : null;
  const who = reading.who ?? (reading.userId == null ? localize('com_ui_usage_shared') : null);
  return (
    <li className="py-3" data-testid={account != null ? 'account-reading' : undefined}>
      <p className="text-text-primary text-sm font-semibold">
        {kind}
        {account != null ? <span className="font-medium"> · {account}</span> : null}
        {who != null ? <span className="text-text-secondary font-normal"> · {who}</span> : null}
      </p>
      {reading.limits.length === 0 ? (
        <p className="text-text-secondary mt-1 text-sm">{localize('com_ui_usage_no_limit')}</p>
      ) : (
        <ul className="divide-border-light divide-y">
          {reading.limits.map((limit) => (
            <LimitBar key={limit.id} limit={limit} alerts={alerts} lang={lang} now={now} />
          ))}
        </ul>
      )}
    </li>
  );
}

export default function UsageWindows({ scope, lang }: { scope: 'own' | 'all'; lang?: string }) {
  const localize = useLocalize();
  const windows = useUsageWindows(scope);
  if (windows.isLoading) {
    return (
      <p role="status" className="text-text-secondary text-sm">
        {localize('com_ui_loading')}
      </p>
    );
  }
  if (windows.isError || windows.data == null) {
    return (
      <div className="flex flex-col gap-3">
        <Callout tone="error" role="alert">
          {localize('com_ui_usage_windows_error')}
        </Callout>
        <div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => windows.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      </div>
    );
  }
  const { readings, alerts, at } = windows.data;
  if (readings.length === 0) {
    return (
      <EmptyState
        icon={Gauge}
        title={localize('com_ui_usage_windows_empty_title')}
        description={localize(
          scope === 'all' ? 'com_ui_usage_windows_empty' : 'com_ui_usage_windows_empty_own',
        )}
      />
    );
  }
  const now = Date.now();
  return (
    <div data-testid="usage-windows">
      <ul className={cn(card, 'divide-border-light divide-y')}>
        {readings.map((reading) => (
          <ReadingRow
            key={`${reading.providerId}:${reading.accountId ?? ''}:${reading.userId ?? reading.who ?? ''}`}
            reading={reading}
            alerts={alerts}
            lang={lang}
            now={now}
          />
        ))}
      </ul>
      {at != null ? (
        <p className="text-text-secondary mt-2 text-xs">
          {localize('com_ui_usage_checked', { when: formatReset(at, now, lang) })}
        </p>
      ) : null}
    </div>
  );
}
