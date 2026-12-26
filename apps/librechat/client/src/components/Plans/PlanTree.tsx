/**
 * TENANT-ONLY. A plan's proposal as the tree the person edits and approves (docs/develop/servers/planning.md), the same in the plan's
 * chat, on the project's page and in Approvals. Its person drops, edits and moves cards and asks for changes; other members
 * read it. It says where the cards go and what that tracker cannot hold; one button says how many, and approves the version
 * the person has looked at: one that changed under them is pointed at first. What a redo changed since they last looked is
 * marked. After the yes it shows what is made and read back; where the tracker refused a card, that card is corrected or left
 * out here and the rest goes on.
 */
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { Button } from '@librechat/client';
import type { Plan, PlanAct, PlanAction, PlanEdit, PlanNode, PlanTreeData } from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import { PlanActionError, isChangeNotMade, isPlanDone, usePlans } from '~/hooks/usePlans';
import { CLOSED, isUnsaved } from './cardView';
import type { CardView } from './cardView';
import PlanFiling, { PlanDestination } from './PlanFiling';
import PlanTreeCard from './PlanTreeCard';
import ChangeForm from './ChangeForm';
import PlanTag from './PlanTag';
import { useLocalize } from '~/hooks';

const ERRORS: Record<string, TranslationKeys> = {
  changed: 'com_ui_plan_tree_error_changed',
  changing: 'com_ui_plan_tree_error_changing',
  gone: 'com_ui_plan_tree_error_gone',
  closed: 'com_ui_plan_tree_error_closed',
  blocked: 'com_ui_plan_tree_error_blocked',
  unread: 'com_ui_plan_tree_error_unread',
};

export default function PlanTree({ plan, act }: { plan: Plan; act: PlanAct }) {
  /* A list carries no card's text: the plan that is shown is read by itself. */
  const scope = useMemo(() => ({ plan: plan.id }), [plan.id]);
  const whole = usePlans(scope).plans.find((each) => each.id === plan.id) ?? plan;
  if (whole.proposal == null) {
    return null;
  }
  return <Tree plan={whole} tree={whole.proposal} act={act} />;
}

function Tree({ plan, tree, act }: { plan: Plan; tree: PlanTreeData; act: PlanAct }) {
  const localize = useLocalize();
  /* What was looked at before this view: what came after it is marked for as long as the view lasts. */
  const [since] = useState(() => tree.seen || tree.version);
  /* The version the button approves: the one looked at here, moved on by the person's own changes. */
  const [looked, setLooked] = useState(tree.version);
  const [error, setError] = useState<TranslationKeys | null>(null);
  const [views, setViews] = useState<Record<string, CardView>>({});
  /** The change being written for the whole plan; null while its box is closed. */
  const [words, setWords] = useState<string | null>(null);
  const [sending, setSending] = useState(0);

  const open = plan.mine && !isPlanDone(plan);
  const correcting = open && tree.refused != null && plan.waitsFor?.reason === 'filing';
  const editable = correcting || (open && tree.decision == null);
  const askable = open && tree.decision == null;

  /* A card drawn again elsewhere is a new node: the keyboard goes back to the same place in it. */
  const active = document.activeElement;
  const held = active?.id.startsWith(`${plan.id}-`) === true ? active.id : null;
  useLayoutEffect(() => {
    if (held != null && document.activeElement === document.body) {
      document.getElementById(held)?.focus();
    }
  });

  useEffect(() => {
    if (plan.mine && tree.version > tree.seen) {
      act(plan.id, 'seen', { version: tree.version }).catch(() => undefined);
    }
  }, [plan.id, plan.mine, tree.version, tree.seen, act]);

  const send = async (action: PlanAction, body?: object) => {
    setError(null);
    setSending((count) => count + 1);
    try {
      const after = await act(plan.id, action, body);
      /* One that changed nothing answers a version somebody else may have made. */
      if (action === 'edit' && after?.edited === true) {
        const version = after.proposal?.version;
        setLooked((was) => (version === was + 1 ? version : was));
      }
      return true;
    } catch (caught) {
      const code = caught instanceof PlanActionError ? caught.code : undefined;
      setError(ERRORS[code ?? ''] ?? 'com_ui_plan_action_failed');
      return false;
    } finally {
      setSending((count) => count - 1);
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
  const marked = (version?: number) =>
    plan.mine && (version ?? 0) > since && <PlanTag mark="changed" />;
  const removed = plan.mine ? tree.removed.filter((each) => each.at > since) : [];
  /* The cards a yes creates and the existing ones it writes into, as the service counts them (`tree.mjs`, `toFile`). */
  const writesInto = (card: PlanNode) =>
    card.overlaps?.choice === 'update' && card.overlaps.writable !== false;
  const toFile = tree.cards.filter((card) => card.dropped !== true && !writesInto(card));
  const updates = tree.cards.filter((card) => card.dropped !== true && writesInto(card)).length;
  const remaining = toFile.filter((card) => card.created == null).length;
  const dropped = tree.cards.filter((card) => card.dropped === true).length;
  const changing = plan.waitsFor?.kind === 'turn';
  const stale = askable && looked !== tree.version;
  const pending = (plan.requests ?? []).filter((request) => request.sent !== true);
  const notMade = isChangeNotMade(plan);
  /* A chat that is gone would not take another try: the header offers a new one. */
  const reason = plan.waitsFor?.reason;
  const retriable = reason !== 'gone' && reason !== 'moved';
  const draft = editable
    ? tree.cards.find((card) => views[card.id] != null && isUnsaved(views[card.id]))
    : undefined;
  let unsaved: string | null = null;
  if (draft != null) {
    unsaved = localize('com_ui_plan_tree_unsaved_card', { 0: draft.title });
  } else if (askable && words != null && words.trim() !== '') {
    unsaved = localize('com_ui_plan_tree_unsaved_change');
  }
  const blocked = sending > 0 || unsaved != null;

  const none: { id: string | null; title: string; added?: number; changed?: number } = {
    id: null,
    title: '',
  };
  const groups = [none, ...tree.milestones].map((milestone) => ({
    milestone,
    cards: tree.cards.filter((card) => card.milestone === milestone.id),
  }));

  const writes = toFile.length + updates;
  let create = localize('com_ui_plan_tree_nothing');
  if (writes > 0 && tree.target?.tracker === 'pages') {
    create = localize('com_ui_plan_tree_save_page');
  } else if (toFile.length > 0 && updates > 0) {
    create = localize('com_ui_plan_tree_create_update', {
      0: String(toFile.length),
      1: String(updates),
    });
  } else if (updates > 0) {
    create = localize('com_ui_plan_tree_update_only', { 0: String(updates) });
  } else if (toFile.length === 1) {
    create = localize('com_ui_plan_tree_create_card');
  } else if (toFile.length > 1) {
    create = localize('com_ui_plan_tree_create_cards', { 0: String(toFile.length) });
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
        {tree.project != null && (
          <p className="text-text-secondary flex flex-wrap items-center gap-2 text-xs wrap-anywhere">
            {localize(
              tree.project.new ? 'com_ui_plan_tree_project_new' : 'com_ui_plan_tree_project',
              { 0: tree.project.title },
            )}
            {marked(tree.projectChanged)}
          </p>
        )}
        {tree.leftOut.length > 0 && (
          <p className="text-text-secondary flex flex-wrap items-center gap-2 text-xs wrap-anywhere">
            {localize('com_ui_plan_tree_left_out', { 0: tree.leftOut.join('; ') })}
            {marked(tree.leftOutChanged)}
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
        const heading = `${plan.id}-${milestone.id ?? 'none'}`;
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
                  base={`${plan.id}-${card.id}`}
                  card={card}
                  tree={tree}
                  editable={editable && card.created == null}
                  askable={askable}
                  view={views[card.id] ?? CLOSED}
                  setView={(change) =>
                    setViews((all) => ({
                      ...all,
                      [card.id]: { ...(all[card.id] ?? CLOSED), ...change },
                    }))
                  }
                  mark={mark(card)}
                  run={run}
                  ask={(text) => send('change', { text, card: card.id })}
                />
              ))}
            </ul>
          </section>
        );
      })}

      {(dropped > 0 || tree.decision !== 'create') && (
        <div className="border-border-light space-y-1 border-t px-3 py-2 text-xs">
          <p className="text-text-secondary empty:hidden">
            {dropped > 0 && `${localize('com_ui_plan_tree_dropped', { 0: String(dropped) })} `}
            {updates > 0 &&
              tree.decision !== 'create' &&
              localize('com_ui_plan_updates', { 0: String(updates) })}
          </p>
          {tree.decision !== 'create' && tree.target != null && (
            <PlanDestination
              tree={tree}
              target={tree.target}
              marked={marked(Math.max(tree.targetChanged ?? 0, tree.besideChanged ?? 0))}
            />
          )}
        </div>
      )}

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
        {notMade && (
          <div className="space-y-2">
            <p role="status" className="text-text-primary text-sm">
              {localize('com_ui_plan_tree_not_made')}
            </p>
            <div className="flex flex-wrap gap-2">
              {retriable && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 max-sm:flex-1"
                  disabled={sending > 0}
                  onClick={() => void send('retry')}
                >
                  {localize('com_ui_plan_try_again')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                className="min-h-11 max-sm:flex-1"
                disabled={sending > 0}
                onClick={() => void send('keep')}
              >
                {localize('com_ui_plan_tree_leave')}
              </Button>
            </div>
          </div>
        )}
        {correcting && tree.refused?.card != null && (
          <p role="alert" className="text-status-error text-sm wrap-anywhere">
            {localize('com_ui_plan_tree_refused', {
              0: tree.cards.find((card) => card.id === tree.refused?.card)?.title ?? '',
              1: tree.refused.reason,
            })}
          </p>
        )}
        {tree.filing != null && (
          <PlanFiling
            plan={plan}
            tree={tree}
            filing={tree.filing}
            busy={sending > 0}
            onUndo={() => void send('undo')}
            onRetry={() => void send('retry')}
          />
        )}
        {askable && words != null && (
          <ChangeForm
            id={`${plan.id}-change`}
            text={words}
            onText={setWords}
            send={(text) => send('change', { text })}
            close={() => setWords(null)}
          />
        )}
        {editable && unsaved != null && (
          <p role="status" className="text-text-primary text-xs wrap-anywhere">
            {unsaved}
          </p>
        )}
        {editable && (
          <div className="flex flex-wrap items-center gap-2">
            {stale && (
              <Button
                type="button"
                variant="submit"
                className="min-h-11 max-sm:w-full"
                onClick={() => setLooked(tree.version)}
              >
                {localize('com_ui_plan_tree_looked')}
              </Button>
            )}
            {askable && !stale && (
              <Button
                type="button"
                variant="submit"
                className="h-auto min-h-11 whitespace-normal max-sm:w-full"
                disabled={blocked || changing || pending.length > 0 || toFile.length === 0}
                onClick={() => void send('approve', { version: looked })}
              >
                {create}
              </Button>
            )}
            {correcting && (
              <Button
                type="button"
                variant="submit"
                className="h-auto min-h-11 whitespace-normal max-sm:w-full"
                disabled={blocked}
                onClick={() => void send('retry')}
              >
                {remaining === 0
                  ? localize('com_ui_plan_tree_finish')
                  : localize('com_ui_plan_tree_left_cards', { 0: String(remaining) })}
              </Button>
            )}
            {askable && words == null && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 max-sm:flex-1"
                onClick={() => {
                  setWords('');
                  requestAnimationFrame(() =>
                    document.getElementById(`${plan.id}-change`)?.focus(),
                  );
                }}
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
