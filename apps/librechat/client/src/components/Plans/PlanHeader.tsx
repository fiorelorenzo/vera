/**
 * TENANT-ONLY. What a plan says of itself wherever it is drawn: its title, the stage it is at among those it goes through,
 * what it waits for and, when it stopped, the way on: trying again, or a new chat of the project when its own is gone.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ListChecks } from 'lucide-react';
import { Button } from '@librechat/client';
import type { Plan, PlanAct, PlanStage } from '~/hooks/usePlans';
import { isChangeNotMade } from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import useAskInProject from '~/hooks/useAskInProject';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const STEPS: [PlanStage, TranslationKeys][] = [
  ['reading', 'com_ui_plan_stage_reading'],
  ['asking', 'com_ui_plan_stage_asking'],
  ['drawing', 'com_ui_plan_stage_drawing'],
  ['proposed', 'com_ui_plan_stage_proposed'],
  ['filing', 'com_ui_plan_stage_filing'],
];

const STOPPED: Record<NonNullable<NonNullable<Plan['waitsFor']>['reason']>, TranslationKeys> = {
  allowance: 'com_ui_plan_stopped_allowance',
  gone: 'com_ui_plan_stopped_gone',
  moved: 'com_ui_plan_stopped_moved',
  drawing: 'com_ui_plan_stopped_drawing',
  error: 'com_ui_plan_stopped_error',
  access: 'com_ui_plan_stopped_access',
  filing: 'com_ui_plan_stopped_filing',
};

/** What the plan waits for, in one sentence; empty when the next move is in its chat. */
export function usePlanWaits(plan: Plan): string {
  const localize = useLocalize();
  const waits = plan.waitsFor;
  if (plan.proposal?.filing?.undo?.finishedAt != null) {
    return localize('com_ui_plan_taken_back');
  }
  if (plan.stage === 'filed') {
    return localize(
      plan.proposal?.target?.tracker === 'pages' ? 'com_ui_plan_filed_page' : 'com_ui_plan_filed',
    );
  }
  if (plan.stage === 'dropped') {
    return localize('com_ui_plan_dropped');
  }
  if (waits == null) {
    return '';
  }
  if (waits.kind === 'stopped') {
    return localize(STOPPED[waits.reason ?? 'error']);
  }
  if (!plan.mine && waits.kind !== 'turn' && waits.kind !== 'filing') {
    return localize('com_ui_plan_waits_someone');
  }
  /* A turn on a plan with a proposal is the change the person asked for. */
  if (waits.kind === 'turn' && plan.requests?.some((request) => request.sent !== true)) {
    return localize('com_ui_plan_tree_changing');
  }
  if (waits.kind === 'answers') {
    return localize('com_ui_plan_waits_answers', { count: waits.count ?? 1 });
  }
  const said: Record<'drawing' | 'approval' | 'filing' | 'turn', TranslationKeys> = {
    drawing: 'com_ui_plan_waits_drawing',
    approval: 'com_ui_plan_waits_approval',
    filing: 'com_ui_plan_waits_filing',
    turn: 'com_ui_plan_waits_turn',
  };
  return localize(said[waits.kind]);
}

export function PlanStages({ stage }: { stage: PlanStage }) {
  const localize = useLocalize();
  if (stage === 'filed' || stage === 'dropped') {
    return null;
  }
  return (
    <ol
      aria-label={localize('com_ui_plan_progress')}
      className="mt-1.5 flex flex-wrap gap-x-1.5 gap-y-1 text-xs"
    >
      {STEPS.map(([step, label]) => (
        <li
          key={step}
          aria-current={step === stage ? 'step' : undefined}
          className={cn(
            'rounded-md border px-2 py-0.5',
            step === stage
              ? 'border-border-heavy text-text-primary font-semibold'
              : 'border-border-light text-text-secondary',
          )}
        >
          {localize(label)}
        </li>
      ))}
    </ol>
  );
}

export default function PlanHeader({
  plan,
  act,
  children,
}: {
  plan: Plan;
  act: PlanAct;
  /** Actions of the surface that draws it. */
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const waits = usePlanWaits(plan);
  const askInProject = useAskInProject();
  const stopped = plan.mine && plan.waitsFor?.kind === 'stopped' ? plan.waitsFor : null;
  /* Trying again would find the same chat gone. */
  const chatLost = stopped?.reason === 'gone' || stopped?.reason === 'moved';
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const retry = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await act(plan.id, 'retry');
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-start gap-2">
        <ListChecks aria-hidden="true" className="text-text-secondary mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
            {plan.title}
          </p>
          <p role="status" className="text-text-secondary text-xs empty:hidden">
            {waits}
          </p>
        </div>
        {/* A refused card and a change that was not made are gone on from in the tree. */}
        {stopped != null &&
          !chatLost &&
          plan.proposal?.refused == null &&
          !isChangeNotMade(plan) && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={retry}>
              {localize('com_ui_plan_try_again')}
            </Button>
          )}
        {children}
      </div>
      {chatLost && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-1.5"
          onClick={() =>
            askInProject(
              plan.project,
              localize('com_ui_plan_go_on_prompt', { 0: plan.title, 1: plan.id }),
              plan.voice,
            )
          }
        >
          {localize('com_ui_plan_go_on')}
        </Button>
      )}
      <PlanStages stage={plan.stage} />
      {failed && (
        <p role="alert" className="text-status-error mt-1 text-xs">
          {localize('com_ui_plan_action_failed')}
        </p>
      )}
    </div>
  );
}
