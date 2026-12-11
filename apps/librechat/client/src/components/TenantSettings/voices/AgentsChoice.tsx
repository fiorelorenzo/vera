import { useId } from 'react';
import { card } from '../ui';
import { useLocalize } from '~/hooks';

export type AgentsMode = 'central' | 'personal';

/** `access.agents` as the file holds it: anything but `personal` is `central`, the default (`packages/core/capabilities.mjs`). */
export const agentsModeOf = (value: unknown): AgentsMode =>
  value === 'personal' ? 'personal' : 'central';

/**
 * Where agents are made (`access.agents`): a plain choice between two answers, each with one sentence. `central` leaves the voices
 * as the only agents, edited in Settings; `personal` lets the roles that see the own-agents section build their own beside them.
 */
export function AgentsChoice({
  value,
  onChange,
  disabled,
}: {
  value: AgentsMode;
  onChange: (next: AgentsMode) => void;
  disabled?: boolean;
}) {
  const t = useLocalize();
  const name = useId();
  const choices: Array<{ mode: AgentsMode; label: string; hint: string }> = [
    {
      mode: 'central',
      label: t('com_tenant_settings_voices_agents_central'),
      hint: t('com_tenant_settings_voices_agents_central_help'),
    },
    {
      mode: 'personal',
      label: t('com_tenant_settings_voices_agents_personal'),
      hint: t('com_tenant_settings_voices_agents_personal_help'),
    },
  ];
  return (
    <fieldset disabled={disabled} className={`${card} min-w-0`}>
      <legend className="sr-only">{t('com_tenant_settings_voices_agents_title')}</legend>
      <ul className="divide-border-light divide-y">
        {choices.map((choice) => (
          <li key={choice.mode}>
            <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-3 text-sm">
              <input
                type="radio"
                name={name}
                className="mt-0.5 h-5 w-5 shrink-0"
                checked={value === choice.mode}
                onChange={() => onChange(choice.mode)}
              />
              <span className="min-w-0">
                <span className="block font-medium">{choice.label}</span>
                <span className="text-text-secondary block text-xs">{choice.hint}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
