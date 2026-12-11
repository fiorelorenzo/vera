import React from 'react';
import { useClearConversationsMutation } from 'librechat-data-provider/react-query';
import { clearAllConversationStorage } from '~/utils';
import { useLocalize, useNewConvo } from '~/hooks';
import DangerDialog from './DangerDialog';

export const ClearChats = () => {
  const localize = useLocalize();
  const { newConversation } = useNewConvo();
  const clearConvosMutation = useClearConversationsMutation();

  return (
    <DangerDialog
      id="clear-all-chats"
      title={localize('com_nav_clear_all_chats')}
      help={localize('com_settings_clear_chats_help')}
      trigger={localize('com_settings_clear_chats_action')}
      dialogTitle={localize('com_nav_confirm_clear')}
      message={localize('com_nav_clear_conversation_confirm_message')}
      confirm={localize('com_settings_clear_chats_action')}
      failed={localize('com_settings_clear_chats_failed')}
      run={({ done, fail }) =>
        clearConvosMutation.mutate(
          {},
          {
            onSuccess: () => {
              clearAllConversationStorage();
              newConversation();
              done();
            },
            onError: fail,
          },
        )
      }
    />
  );
};
