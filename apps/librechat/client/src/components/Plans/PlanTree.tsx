/**
 * TENANT-ONLY. A plan's proposal as the tree the person edits and approves (docs/servers/planning.md), the same in the plan's
 * chat, on the project's page and in Approvals. Its person drops, edits and moves cards and asks for changes; other members
 * read it. One button says how many cards and where they go, and approves the version the person has looked at: one that
 * changed under them is pointed at first. What a redo changed since they last looked is marked.
 */
import { useEffect, useId, useState } from 'react';
import { Button } from '@librechat/client';
import type { Plan, PlanAct, PlanEdit, PlanTreeData } from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import { PlanActionError, isPlanDone } from '~/hooks/usePlans';
import PlanTreeCard from './PlanTreeCard';
import ChangeForm from './ChangeForm';
import PlanTag from './PlanTag';
import { useLocalize } from '~/hooks';

const ERRORS: Record<string, TranslationKeys> = {
  changed: 'com_ui_plan_tree_error_changed',
  gone: 'com_ui_plan_tree_error_gone',
  closed: 'com_ui_plan_tree_error_closed',
};

export default function PlanTree({ plan, act }: { plan: Plan; act: PlanAct }) {
  if (plan.proposal == null) {
    return null;
  }
  return <Tree plan={plan} tree={plan.proposal} act={act} />;
}

function Tree({ plan, tree, act }: { plan: Plan; tree: PlanTreeData; act: PlanAct }) {
  const localize = useLocalize();
  const id = useId();
  const editable = plan.mine && tree.decision == null && !isPlanDone(plan);
  /* What was looked at before this view: what came after it is marked for as long as the view lasts. */
  const [since] = useState(() => tree.seen || tree.version);
  /* The version the button approves: the one looked at here, moved on by the person's own changes. */
  const [looked, setLooked] = useState(tree.version);
  const [error, setError] = useState<TranslationKeys | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (plan.mine && tree.version > tree.seen) {
      act(plan.id, 'seen', { version: tree.version }).catch(() => undefined);
    }
  }, [plan.id, plan.mine, tree.version, tree.seen, act]);

  const send = async (action: 'edit' | 'change' | 'approve' | 'drop', body?: object) => {
    setError(null);
    try {
      const after = await act(plan.id, action, body);
      const version = after?.proposal?.version;
      setLooked((was) => (version === was + 1 ? version : was));
      return true;
    } catch (caught) {
      const code = caught instanceof PlanActionError ? caught.code : undefined;
      setError(ERRORS[code ?? ''] ?? 'com_ui_plan_action_failed');
      return false;
    }
  };
  const run = (edit: PlanEdit) => send('edit', edit);

  const mark = (item: { added?: number; changed?: number }) => {
    if (!plan.mine) {
      return null;
    }
    if ((item.added ?? 0) > since) {
      return 'new' as const;
    }
    return (item.changed ?? 0) > since ? ('changed' as const) : null;
  };
  const removed = plan.mine ? tree.removed.filter((each) => each.at > since) : [];
  /* The cards a yes creates, as the service counts them (`tree.mjs`, `toFile`). */
  const toFile = tree.cards.filter(
    (card) => card.dropped !== true && (card.overlaps?.choice ?? 'create') === 'create',
  ).length;
  const dropped = tree.cards.filter((card) => card.dropped === true).length;
  const left = tree.cards.filter(
    (card) => card.dropped !== true && card.overlaps != null && card.overlaps.choice !== 'create',
  ).length;
  const changing = plan.waitsFor?.kind === 'turn';
  const stale = editable && looked !== tree.version;
  const pending = (plan.requests ?? []).filter((request) => request.sent !== true);

  const none: { id: string | null; title: string; added?: number; changed?: number } = {
    id: null,
    title: '',
  };
  const groups = [none, ...tree.milestones].map((milestone) => ({
    milestone,
    cards: tree.cards.filter((card) => card.milestone === milestone.id),
  }));

  let create = localize('com_ui_plan_tree_nothing');
  if (toFile === 1) {
    create = localize('com_ui_plan_tree_create_card', { 0: tree.beside });
  } else if (toFile > 1) {
    create = localize('com_ui_plan_tree_create_cards', { 0: String(toFile), 1: tree.beside });
  }

  return (
    <div
      /* What the keyboard reaches is scrolled clear of the button that stays on screen. */
      className="border-border-light bg-surface-primary rounded-xl border [&_:is(a,button,input,select,textarea)]:scroll-mb-40"
      data-testid="plan-tree"
    >
      <div className="space-y-1 px-3 py-2">
        {/* Said by the plan's header above where it is the same. */}
        {tree.title !== plan.title && (
          <p className="text-text-primary text-sm font-semibold wrap-anywhere">{tree.title}</p>
        )}
        <p className="text-text-secondary flex flex-wrap items-center gap-2 text-xs wrap-anywhere">
          {localize(
            tree.project.new ? 'com_ui_plan_tree_project_new' : 'com_ui_plan_tree_project',
            { 0: tree.project.title },
          )}
          {plan.mine && (tree.projectChanged ?? 0) > since && <PlanTag mark="changed" />}
        </p>
        {tree.leftOut.length > 0 && (
          <p className="text-text-secondary flex flex-wrap items-center gap-2 text-xs wrap-anywhere">
            {localize('com_ui_plan_tree_left_out', { 0: tree.leftOut.join('; ') })}
            {plan.mine && (tree.leftOutChanged ?? 0) > since && <PlanTag mark="changed" />}
          </p>
        )}
        {removed.length > 0 && (
          <p className="text-text-primary text-xs wrap-anywhere">
            {localize('com_ui_plan_tree_removed', {
              0: removed.map((each) => each.title).join(', '),
            })}
          </p>
        )}
      </div>

      {groups.map(({ milestone, cards }) => {
        if (milestone.id == null && cards.length === 0) {
          return null;
        }
        const heading = `${id}-${milestone.id ?? 'none'}`;
        const added = milestone.id == null ? null : mark(milestone);
        return (
          <section
            key={milestone.id ?? ''}
            aria-labelledby={milestone.id == null ? undefined : heading}
            className="border-border-light border-t"
          >
            {milestone.id != null && (
              <h3
                id={heading}
                className="bg-surface-secondary text-text-primary flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs font-semibold wrap-anywhere"
              >
                {milestone.title}
                {added != null && <PlanTag mark={added} />}
              </h3>
            )}
            <ul>
              {cards.map((card) => (
                <PlanTreeCard
                  key={card.id}
                  card={card}
                  tree={tree}
                  editable={editable}
                  mark={mark(card)}
                  run={run}
                  ask={(text) => send('change', { text, card: card.id })}
                />
              ))}
            </ul>
          </section>
        );
      })}

      <div className="border-border-light space-y-1 border-t px-3 py-2 text-xs">
        <p className="text-text-secondary empty:hidden">
          {dropped > 0 && `${localize('com_ui_plan_tree_dropped', { 0: String(dropped) })} `}
          {left > 0 && localize('com_ui_plan_tree_left_alone', { 0: String(left) })}
        </p>
        {tree.decision !== 'create' && (
          <p className="text-text-secondary">
            {localize(
              tree.project.new ? 'com_ui_plan_tree_not_yet_project' : 'com_ui_plan_tree_not_yet',
              { 0: tree.beside },
            )}
          </p>
        )}
      </div>

      <div className="border-border-light bg-surface-primary sticky bottom-0 space-y-2 rounded-b-xl border-t px-3 py-2 empty:hidden">
        {pending.length > 0 && (
          <ul className="text-text-secondary text-xs wrap-anywhere">
            {pending.map((request) => (
              <li key={request.id}>{localize('com_ui_plan_tree_asked', { 0: request.text })}</li>
            ))}
          </ul>
        )}
        {(changing || stale) && (
          <p role="status" className="text-text-primary text-xs">
            {localize(changing ? 'com_ui_plan_tree_changing' : 'com_ui_plan_tree_stale')}
          </p>
        )}
        {tree.decision === 'create' && (
          <p className="text-text-primary text-sm">
            {localize(
              plan.stage === 'filed' ? 'com_ui_plan_tree_created' : 'com_ui_plan_tree_creating',
              { 0: tree.beside },
            )}
          </p>
        )}
        {editable && asking && (
          <ChangeForm send={(text) => send('change', { text })} close={() => setAsking(false)} />
        )}
        {editable && (
          <div className="flex flex-wrap items-center gap-2">
            {stale ? (
              <Button
                type="button"
                variant="submit"
                className="min-h-11 max-sm:w-full"
                onClick={() => setLooked(tree.version)}
              >
                {localize('com_ui_plan_tree_looked')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="submit"
                className="h-auto min-h-11 whitespace-normal max-sm:w-full"
                disabled={busy || changing || toFile === 0}
                onClick={async () => {
                  setBusy(true);
                  await send('approve', { version: looked });
                  setBusy(false);
                }}
              >
                {create}
              </Button>
            )}
            {!asking && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 max-sm:flex-1"
                onClick={() => setAsking(true)}
              >
                {localize('com_ui_plan_tree_ask')}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => void send('drop')}
            >
              {localize('com_ui_plan_drop')}
            </Button>
          </div>
        )}
        {error != null && (
          <p role="alert" className="text-status-error text-xs">
            {localize(error)}
          </p>
        )}
      </div>
    </div>
  );
}
