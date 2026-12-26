/**
 * TENANT-ONLY. What waits for the person and belongs to no chat, in the right panel of a chat that has begun: the questions as
 * rows and the cards filed for them as a quiet row.
 */
import { useRecoilState, useRecoilValue } from 'recoil';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import RowList from '../Initiative/RowList';
import { isOfThisChat, useQuestionRows } from './questionRows';
import { useFiledRow } from '../Code/filedRow';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function QuestionsPanel() {
  const localize = useLocalize();
  const { asks, answerGate } = useTenantAsks();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  const conversationId = useRecoilValue(store.conversationByIndex(0))?.conversationId;
  const rows = useQuestionRows(
    asks.filter((ask) => !isOfThisChat(ask, conversationId)),
    answerGate,
    focus,
  );
  const filed = useFiledRow();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="questions-panel-body">
      <RowList
        rows={filed == null ? rows : [...rows, filed]}
        label={localize('com_ui_waiting_title')}
        openBlocking
        focusId={focus}
        onFocused={() => setFocus(null)}
        idle={
          <p className="text-text-secondary mb-2 text-sm" role="status">
            {localize('com_ui_waiting_none')}
          </p>
        }
      />
    </div>
  );
}
