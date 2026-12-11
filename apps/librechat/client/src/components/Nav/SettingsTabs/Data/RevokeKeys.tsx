import React from 'react';
import { useRevokeAllUserKeysMutation } from 'librechat-data-provider/react-query';
import { useLocalize } from '~/hooks';
import DangerDialog from './DangerDialog';

export const RevokeKeys = ({ disabled = false }: { disabled?: boolean }) => {
  const localize = useLocalize();
  const revokeKeysMutation = useRevokeAllUserKeysMutation();

  return (
    <DangerDialog
      id="revoke-info"
      title={localize('com_ui_revoke_keys')}
      help={localize('com_settings_revoke_keys_help')}
      trigger={localize('com_settings_revoke_keys_action')}
      dialogTitle={localize('com_ui_revoke_keys')}
      message={localize('com_ui_revoke_keys_confirm')}
      confirm={localize('com_settings_revoke_keys_action')}
      failed={localize('com_settings_revoke_keys_failed')}
      disabled={disabled}
      run={({ done, fail }) =>
        revokeKeysMutation.mutate(
          {},
          {
            onSuccess: done,
            onError: fail,
          },
        )
      }
    />
  );
};
