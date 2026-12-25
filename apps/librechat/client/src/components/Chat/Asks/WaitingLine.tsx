/**
 * TENANT-ONLY. The one line above the composer of a chat that has begun: how many questions wait that belong to no chat. It
 * opens them in the right panel, so that nothing else covers what the person is reading.
 */
import { CodeXml, CircleHelp } from 'lucide-react';
import { useRecoilState, useRecoilValue } from 'recoil';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { QUESTIONS_BUTTON_ID, QUESTIONS_PANEL_ID } from './ids';
import { isCode, planOf } from './questionRows';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function WaitingLine() {
  const localize = useLocalize();
  const { asks } = useTenantAsks();
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const conversationId = useRecoilValue(store.conversationByIndex(0))?.conversationId;
  /* The questions of this chat's own plan are drawn with it (`Plans/PlanLine`). */
  const questions = asks.filter(
    (ask) =>
      ask.kind === 'gate' && ask.status === 'pending' && planOf(ask)?.chat !== conversationId,
  );
  const open = panel === 'questions';
  const Icon = questions.every(isCode) ? CodeXml : CircleHelp;
  let said = '';
  if (questions.length > 0) {
    said = localize(
      questions.every(isCode) ? 'com_ui_question_line_code' : 'com_ui_question_line',
      { count: questions.length },
    );
  }
  /* The live region stays in the page, so a question that arrives is announced. */
  return (
    <div className="mx-auto w-full max-w-3xl shrink-0 px-3 empty:hidden xl:max-w-4xl">
      <p className="sr-only" role="status">
        {said}
      </p>
      {questions.length > 0 && (
        <div className="border-border-light bg-surface-primary mb-2 flex items-center gap-2 rounded-xl border py-1 pr-1 pl-3">
          <Icon aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
          <span className="text-text-primary min-w-0 flex-1 truncate text-sm" aria-hidden="true">
            {said}
          </span>
          <button
            id={QUESTIONS_BUTTON_ID}
            type="button"
            aria-expanded={open}
            aria-controls={open ? QUESTIONS_PANEL_ID : undefined}
            aria-label={localize(
              open ? 'com_ui_question_line_close' : 'com_ui_question_line_open',
              {
                0: said,
              },
            )}
            onClick={() => setPanel(open ? null : 'questions')}
            className="text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
          >
            {localize(open ? 'com_ui_question_line_hide' : 'com_ui_question_line_show')}
          </button>
        </div>
      )}
    </div>
  );
}
