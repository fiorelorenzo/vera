/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * When the administrators are told (`spend.alerts`, LOR-706): the shares of a limit window at which the host's guard sends one
 * notification per window. One to four thresholds in percent, each higher than the one before. A bad list is explained in place
 * and never staged, so the foot bar can only ever hold a value the service will accept. Nothing is stopped at a threshold.
 */
import { useId, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { currentValue } from '../ops';
import type { Staged } from '../ops';
import { Callout, CONTROL, DANGER } from '../ui';
import { alertsProblem, fractionsOf, percentsOf } from './model';
import type { AlertsProblem } from './model';

const PATH = ['spend', 'alerts'];
const DEFAULTS = [0.8, 0.95];
const PROBLEMS: Record<AlertsProblem, TranslationKeys> = {
  empty: 'com_tenant_settings_usage_alerts_empty',
  max: 'com_tenant_settings_usage_alerts_max',
  range: 'com_tenant_settings_usage_alerts_range',
  order: 'com_tenant_settings_usage_alerts_order',
};

export default function UsageAlerts({
  config,
  staged,
  canWrite,
  onChange,
}: {
  config: unknown;
  staged: Staged;
  canWrite: boolean;
  onChange: (path: Array<string | number>, value: unknown) => void;
}) {
  const localize = useLocalize();
  const groupId = useId();
  const held = currentValue(config, staged, PATH);
  const initial = percentsOf(Array.isArray(held) ? (held as number[]) : DEFAULTS);
  /** What is typed, as text: a half-typed number is not a threshold yet. */
  const [draft, setDraft] = useState<string[]>(initial.map(String));
  const numbers = draft.map((text) => (text.trim() === '' ? Number.NaN : Number(text)));
  const problem = alertsProblem(numbers);

  const update = (next: string[]) => {
    setDraft(next);
    const parsed = next.map((text) => (text.trim() === '' ? Number.NaN : Number(text)));
    if (alertsProblem(parsed) === null) {
      onChange(PATH, fractionsOf(parsed));
    }
  };

  return (
    <div data-testid="usage-alerts">
      {!canWrite ? (
        <Callout tone="info" className="mb-3">
          {localize('com_tenant_settings_usage_alerts_need_write')}
        </Callout>
      ) : null}
      <ul className="flex flex-col gap-2" aria-labelledby={groupId}>
        {draft.map((text, index) => (
          <li key={index} className="flex flex-wrap items-center gap-2">
            <label className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <span className="min-w-24">
                {localize('com_tenant_settings_usage_alerts_label', { n: index + 1 })}
              </span>
              <span className="flex items-center gap-1.5">
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={100}
                  step={1}
                  value={text}
                  disabled={!canWrite}
                  aria-invalid={problem !== null}
                  onChange={(event) =>
                    update(draft.map((t, i) => (i === index ? event.target.value : t)))
                  }
                  className={cn(
                    CONTROL,
                    'text-text-primary focus-visible:outline-text-primary w-24 px-3 text-right text-sm tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
                  )}
                />
                <span aria-hidden="true" className="text-text-secondary">
                  %
                </span>
              </span>
            </label>
            {canWrite && draft.length > 1 ? (
              <Button
                type="button"
                variant="outline"
                className={DANGER}
                aria-label={localize('com_tenant_settings_usage_alerts_remove_label', {
                  percent: Number.isFinite(numbers[index]) ? numbers[index] : index + 1,
                })}
                onClick={() => update(draft.filter((_, i) => i !== index))}
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {localize('com_tenant_settings_usage_alerts_remove')}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <span id={groupId} className="sr-only">
        {localize('com_tenant_settings_usage_alerts_title')}
      </span>
      {problem !== null ? (
        <p role="alert" className="text-status-error mt-2 text-sm">
          {localize(PROBLEMS[problem])}
        </p>
      ) : null}
      {canWrite && draft.length < 4 ? (
        <Button
          type="button"
          variant="outline"
          className="mt-3 min-h-11"
          onClick={() => {
            const last = Number.isFinite(numbers[numbers.length - 1])
              ? numbers[numbers.length - 1]
              : 90;
            update([...draft, String(Math.min(100, last + 5))]);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {localize('com_tenant_settings_usage_alerts_add')}
        </Button>
      ) : null}
    </div>
  );
}
