/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The person's own switch for Vera's rounds, in their Account settings. Drawn only where the installation has them on (the
 * row's `show`): with them off for everyone there is nothing to turn off.
 */
import { Switch, useToastContext } from '@librechat/client';
import { useInitiativeQuery, useInitiativeMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

export default function InitiativeSwitch() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data } = useInitiativeQuery();
  const set = useInitiativeMutation();

  const onToggle = (enabled: boolean) =>
    set.mutate(enabled, {
      onError: () =>
        showToast({
          message: localize('com_ui_error_updating_preferences'),
          severity: NotificationSeverity.ERROR,
          showIcon: true,
        }),
    });

  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <div id="initiative-label">{localize('com_ui_initiative')}</div>
        <p id="initiative-description" className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_initiative_description')}
        </p>
      </div>
      <Switch
        checked={set.isLoading ? set.variables === true : data?.enabled !== false}
        onCheckedChange={onToggle}
        disabled={data == null || set.isLoading}
        aria-labelledby="initiative-label"
        aria-describedby="initiative-description"
      />
    </div>
  );
}
