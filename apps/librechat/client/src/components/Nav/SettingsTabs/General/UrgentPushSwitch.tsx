/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The person's switch for the notification of what cannot wait. It is kept on the head, so it holds on every device, and it is
 * drawn only while the assistant's own rounds run for them and there is a service to send it.
 */
import { Switch, useToastContext } from '@librechat/client';
import { useInitiativeQuery, useInitiativePushMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

export default function UrgentPushSwitch() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data } = useInitiativeQuery();
  const set = useInitiativePushMutation();

  if (!data?.available || !data.enabled || data.push == null) {
    return null;
  }

  const onToggle = (push: boolean) =>
    set.mutate(push, {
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
        <div id="urgent-push-label">{localize('com_ui_urgent_push')}</div>
        <p id="urgent-push-description" className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_urgent_push_description')}
        </p>
      </div>
      <Switch
        checked={set.isLoading ? set.variables === true : data.push}
        onCheckedChange={onToggle}
        disabled={set.isLoading}
        aria-labelledby="urgent-push-label"
        aria-describedby="urgent-push-description"
      />
    </div>
  );
}
