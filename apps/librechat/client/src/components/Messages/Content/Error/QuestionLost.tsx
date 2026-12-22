import { useContext } from 'react';
import { useIsMessagesViewReadOnly } from '~/Providers/MessagesViewContext';
import { ChatContext } from '~/Providers/ChatContext';
import { ErrorAction, ErrorActions, ErrorBody } from './parts';
import { useLocalize } from '~/hooks';

/**
 * TENANT-ONLY. A question the head could not restore after a restart or an update
 * (`APPROVAL_QUESTION_LOST`, packages/api/src/agents/hitl/unsaved.ts): the sentence, and the way to
 * have the step run again.
 */
export default function QuestionLost() {
  const localize = useLocalize();
  const chat = useContext(ChatContext);
  const readOnly = useIsMessagesViewReadOnly();
  return (
    <ErrorBody>
      <div>{localize('com_error_approval_question_lost')}</div>
      {chat?.ask != null && !readOnly && (
        <ErrorActions>
          <ErrorAction
            disabled={chat.isSubmitting}
            onClick={() => chat.ask({ text: localize('com_ui_run_step_again_request') })}
          >
            {localize('com_ui_run_step_again')}
          </ErrorAction>
        </ErrorActions>
      )}
    </ErrorBody>
  );
}
