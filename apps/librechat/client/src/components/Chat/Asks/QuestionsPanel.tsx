/**
 * TENANT-ONLY. What waits for the person and belongs to no chat, in the right panel of a chat that has begun: the questions as
 * rows, the older kinds as their cards, and the cards filed for them as a quiet row.
 */
import { useRecoilState } from 'recoil';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { hasAbout, useQuestionRows } from './questionRows';
import RowList from '../Initiative/RowList';
import { useFiledRow } from '../Code/filedRow';
import { useLocalize } from '~/hooks';
import AskStack from './AskStack';
import store from '~/store';

const isCard = (ask: TenantAsk) => ask.kind === 'gate' && !hasAbout(ask);

export default function QuestionsPanel() {
  const localize = useLocalize();
  const { asks, answerGate } = useTenantAsks();
  const rows = useQuestionRows(asks, answerGate);
  const filed = useFiledRow();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  const cards = asks.some((ask) => isCard(ask) && ask.status === 'pending');
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="questions-panel-body">
      <RowList
        rows={filed == null ? rows : [...rows, filed]}
        label={localize('com_ui_waiting_title')}
        openBlocking
        focusId={focus}
        onFocused={() => setFocus(null)}
        idle={
          cards ? null : (
            <p className="text-text-secondary mb-2 text-sm" role="status">
              {localize('com_ui_waiting_none')}
            </p>
          )
        }
      />
      <AskStack scope="unscoped" filter={isCard} focusId={focus} />
    </div>
  );
}
