/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Keys for programs".
 *
 * Asked before `features.outside` is turned on: every program key made before the access rules stops answering with it.
 */
import { useQuery } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { StepDialog } from './ui';

export default function OutsideConfirm({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const localize = useLocalize();
  const counts = useQuery<{ keys: number; people: number }>(
    ['tenant-settings', 'keys-closing'],
    () => request.get(`${apiBaseUrl()}/api/api-keys/closing`),
    { cacheTime: 0, retry: false },
  );
  let text: string | null = null;
  if (counts.isError) {
    text = localize('com_tenant_settings_outside_keys_unknown');
  } else if (counts.data) {
    text =
      counts.data.keys === 0
        ? localize('com_tenant_settings_outside_keys_none')
        : localize('com_tenant_settings_outside_keys_text', counts.data);
  }

  return (
    <StepDialog
      open
      onOpenChange={(open) => (open ? undefined : onCancel())}
      title={localize('com_tenant_settings_outside_keys_title')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="submit"
            className="min-h-11"
            disabled={counts.isLoading}
            onClick={onConfirm}
          >
            {localize('com_tenant_settings_outside_keys_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm" role="status">
        {text}
      </p>
    </StepDialog>
  );
}
