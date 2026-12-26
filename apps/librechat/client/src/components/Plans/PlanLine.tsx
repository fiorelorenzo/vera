/**
 * TENANT-ONLY. A plan in the chat it goes on in, above the composer: its stage, what it waits for, its questions as rows,
 * answered there, and its proposal as the tree to edit and approve. Only a chat of a project has one.
 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import { useRecoilState, useRecoilValue } from 'recoil';
import RowList from '~/components/Chat/Initiative/RowList';
import { isProposal, planOf, useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { isPlanDone, isProposalAwaited, usePlans } from '~/hooks/usePlans';
import { useLocalize } from '~/hooks';
import PlanHeader from './PlanHeader';
import PlanTree from './PlanTree';
import store from '~/store';
import { cn } from '~/utils';

export default function PlanLine({ submitting }: { submitting: boolean }) {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const conversationId = conversation?.conversationId;
  /* A new chat has no id of its own yet. */
  if (conversation?.chatProjectId == null || conversationId == null || conversationId === 'new') {
    return null;
  }
  return <ChatPlan key={conversationId} conversationId={conversationId} submitting={submitting} />;
}

function ChatPlan({ conversationId, submitting }: { conversationId: string; submitting: boolean }) {
  const localize = useLocalize();
  const scope = useMemo(() => ({ conversation: conversationId }), [conversationId]);
  const { plans, act, refetch, enabled } = usePlans(scope);
  const { asks, answerGate } = useTenantAsks();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  const rows = useQuestionRows(
    asks.filter((ask) => planOf(ask)?.chat === conversationId && !isProposal(ask)),
    answerGate,
    focus,
  );

  /* A plan is started and changed by the voice during a turn: read it again as each one ends, and as a question comes or goes. */
  const open = asks.filter((ask) => ask.status === 'pending').length;
  useEffect(() => {
    if (enabled && !submitting) {
      refetch();
    }
  }, [enabled, submitting, open, refetch]);

  /* The newest under way, else the one that just ended here. */
  const plan = plans.find((each) => !isPlanDone(each)) ?? plans[0];
  /* Opens by itself while the proposal is the person's move or being redone for them, and stays: theirs to close. */
  const [shown, setShown] = useState<boolean | null>(null);
  if (shown === null && plan != null && isProposalAwaited(plan)) {
    setShown(true);
  }
  /* A plan taken back half way stays, so that what was closed and what was left can be read. */
  if (plan == null || (plan.stage === 'dropped' && plan.proposal?.filing?.undo == null)) {
    return null;
  }
  const expanded = shown === true;
  return (
    <section
      aria-label={localize('com_ui_plan_voice')}
      className="mx-auto w-full max-w-3xl shrink-0 px-3 xl:max-w-4xl"
      data-testid="plan-line"
    >
      <div className="border-border-light bg-surface-primary mb-2 rounded-xl border px-3 py-2">
        <PlanHeader plan={plan} act={act}>
          {plan.proposal != null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-sm:min-h-11"
              aria-expanded={expanded}
              aria-label={localize(expanded ? 'com_ui_plan_tree_hide' : 'com_ui_plan_tree_show')}
              onClick={() => setShown(!expanded)}
            >
              <ChevronDown
                aria-hidden="true"
                className={cn('size-4 motion-safe:transition-transform', expanded && 'rotate-180')}
              />
            </Button>
          )}
        </PlanHeader>
      </div>
      {plan.proposal != null && expanded && (
        /* Its own scroll, so that the chat stays reachable above it. */
        <div className="border-border-light mb-2 max-h-[55dvh] overflow-y-auto rounded-xl border-b">
          <PlanTree plan={plan} act={act} />
        </div>
      )}
      {rows.length > 0 && (
        <div className="mb-2 max-h-[40vh] overflow-y-auto">
          <RowList
            /* The plan is named above them, and it is stopped on them: the first starts open. */
            rows={rows.map((row) => ({
              ...row,
              voice: undefined,
              note: undefined,
              state: 'blocking' as const,
            }))}
            label={localize('com_ui_waiting_title')}
            openBlocking
            focusId={focus}
            onFocused={() => setFocus(null)}
          />
        </div>
      )}
    </section>
  );
}
