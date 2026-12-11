import { useId, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { isEmail } from '../accounts/ops';
import { CONTROL, FormRow } from '../ui';
import { GivenPanel } from './GivenTo';
import { useHolderName } from './uses';
import { serviceOfHolder } from './services';

/**
 * Who an account is given to, as the Given-to panel: a tick per person the installation knows (the owner and the members of every role),
 * a tick per internal service that can spend an account (named as the service, never as `service:translation`), plus a field to add
 * someone by email. Used by an account's row and by the last step of the add flow, so the gesture is one. Nothing here is sent: the
 * caller decides when `value` is saved. Everyone named stays on the list even when the installation no longer knows them, so they can
 * be seen and unticked.
 */
export function PeoplePicker({
  people,
  services = [],
  value,
  onChange,
  disabled,
  denied,
}: {
  /** Every person an administrator can pick (emails). */
  people: readonly string[];
  /** The internal services an account can be given to, as holder strings (`service:translation`), listed next to the people. */
  services?: readonly string[];
  /** Who is ticked: emails (lowercase) and `service:<id>` entries. */
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  /** Said when `disabled` is because the person may not give accounts. */
  denied?: string;
}) {
  const t = useLocalize();
  const nameOfHolder = useHolderName();
  const address = useId();
  const [typed, setTyped] = useState('');
  const candidate = typed.trim().toLowerCase();
  const addable = isEmail(candidate) && !value.includes(candidate);
  const known = [...new Set([...people, ...services, ...value])];
  const withServices = services.length > 0 || value.some((holder) => serviceOfHolder(holder));

  const add = () => {
    if (!addable) return;
    onChange([...value, candidate]);
    setTyped('');
  };

  return (
    <GivenPanel
      legend={t(
        withServices ? 'com_tenant_settings_services_give_legend' : 'com_ui_accounts_give_legend',
      )}
      help={t(
        withServices ? 'com_tenant_settings_services_give_help' : 'com_ui_accounts_give_help',
      )}
      options={known.map((holder) => ({
        value: holder,
        label: nameOfHolder(holder),
        hint: serviceOfHolder(holder) ? t('com_tenant_settings_services_holder_hint') : undefined,
      }))}
      value={value}
      onChange={onChange}
      disabled={disabled}
      denied={denied}
      emptyWarning={t('com_ui_accounts_give_none_warning')}
    >
      <FormRow htmlFor={address} label={t('com_ui_accounts_give_add_label')}>
        <div className="flex gap-2">
          <Input
            id={address}
            className={CONTROL}
            type="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={typed}
            disabled={disabled}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={disabled || !addable}
            onClick={add}
          >
            {t('com_ui_accounts_give_add')}
          </Button>
        </div>
      </FormRow>
    </GivenPanel>
  );
}
