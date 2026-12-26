/**
 * TENANT-ONLY. Where a plan's cards go and what that tracker cannot hold, said before the yes; after it, what is being created,
 * what was read back, why it stopped and, for a while, taking it back (docs/develop/servers/planning.md, "Filing").
 */
import type { ReactNode } from 'react';
import { Check, CircleAlert, Circle } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import type {
  Plan,
  PlanFilingState,
  PlanTarget,
  PlanTreeData,
  PlanTracker,
} from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const TRACKERS: Partial<Record<PlanTracker, string>> = {
  linear: 'Linear',
  jira: 'Jira',
  github: 'GitHub',
};

const CANNOT: Record<string, TranslationKeys> = {
  milestones_epics: 'com_ui_plan_cannot_milestones_epics',
  milestones: 'com_ui_plan_cannot_milestones',
  project_epic: 'com_ui_plan_cannot_project_epic',
  no_new_project: 'com_ui_plan_cannot_new_project',
  estimates: 'com_ui_plan_cannot_estimates',
  dependencies: 'com_ui_plan_cannot_dependencies',
  labels: 'com_ui_plan_cannot_labels',
  board: 'com_ui_plan_cannot_board',
  backlog: 'com_ui_plan_cannot_backlog',
};

const BLOCKED: Record<string, TranslationKeys> = {
  sign_in: 'com_ui_plan_blocked_sign_in',
  access: 'com_ui_plan_blocked_access',
  denied: 'com_ui_plan_blocked_denied',
  full: 'com_ui_plan_blocked_full',
  no_issues: 'com_ui_plan_blocked_no_issues',
  app_read_only: 'com_ui_plan_blocked_app_read_only',
  no_pages: 'com_ui_plan_blocked_no_pages',
  beside: 'com_ui_plan_blocked_beside',
  moved: 'com_ui_plan_blocked_moved',
};

const FIELDS: Record<string, TranslationKeys> = {
  title: 'com_ui_plan_field_title',
  text: 'com_ui_plan_field_text',
  estimate: 'com_ui_plan_field_estimate',
  milestone: 'com_ui_plan_field_milestone',
  labels: 'com_ui_plan_field_labels',
  dependencies: 'com_ui_plan_field_dependencies',
  comment: 'com_ui_plan_field_comment',
  link: 'com_ui_plan_field_link',
};

const WHY: Record<string, TranslationKeys> = {
  changed: 'com_ui_plan_why_changed',
  updated: 'com_ui_plan_why_updated',
  gone: 'com_ui_plan_why_gone',
  milestone: 'com_ui_plan_why_milestone',
  project: 'com_ui_plan_why_project',
  assigned: 'com_ui_plan_why_assigned',
  unsure: 'com_ui_plan_why_unsure',
  no_cancel: 'com_ui_plan_why_no_cancel',
};

/** Where a new card starts, so that Vera Code does not take it by itself. */
const STARTS: Partial<Record<PlanTracker, TranslationKeys>> = {
  linear: 'com_ui_plan_dest_backlog',
  jira: 'com_ui_plan_dest_backlog_jira',
  github: 'com_ui_plan_dest_no_ready',
};

/** Why nothing can be created there yet, or why it stopped, in the person's words. */
function useBlockedWords() {
  const localize = useLocalize();
  return (
    tracker: PlanTracker,
    blocked: { code: string; message?: string; max?: number; used?: number; need?: number },
    name?: string,
  ) => {
    const at = TRACKERS[tracker] ?? name ?? '';
    const key = BLOCKED[blocked.code];
    if (key == null) {
      return localize('com_ui_plan_blocked_tracker', { 0: at, 1: blocked.message ?? '' });
    }
    return localize(key, {
      0: at,
      1: String(blocked.max ?? ''),
      2: String(blocked.used ?? ''),
      3: String(blocked.need ?? ''),
    });
  };
}

/** Before the yes: where the cards go and what cannot be held there. */
export function PlanDestination({
  tree,
  target,
  marked,
}: {
  tree: PlanTreeData;
  target: PlanTarget;
  marked: ReactNode;
}) {
  const localize = useLocalize();
  const blockedWords = useBlockedWords();
  const tracker = TRACKERS[target.tracker] ?? '';
  let where: string;
  if (target.tracker === 'pages') {
    where = localize('com_ui_plan_dest_pages');
  } else if (target.tracker === 'none') {
    where = localize('com_ui_plan_dest_none');
  } else if (target.tracker === 'github') {
    where = localize('com_ui_plan_dest_issues', { 0: target.name ?? tracker });
  } else {
    const name = target.newProject === true ? (tree.project?.title ?? '') : (target.name ?? '');
    const team = target.team?.name;
    if (target.newProject === true) {
      where = localize(team == null ? 'com_ui_plan_dest_new' : 'com_ui_plan_dest_new_team', {
        0: name,
        1: tracker,
        2: team ?? '',
      });
    } else {
      where = localize(
        team == null ? 'com_ui_plan_dest_project' : 'com_ui_plan_dest_project_team',
        { 0: name, 1: tracker, 2: team ?? '' },
      );
    }
  }
  const { like } = target;
  const taken = [
    ...(like?.labels.length
      ? [localize('com_ui_plan_like_labels', { 0: like.labels.join(', ') })]
      : []),
    ...(like?.milestone != null
      ? [localize('com_ui_plan_like_milestone', { 0: like.milestone.name })]
      : []),
    ...(like?.epic != null ? [localize('com_ui_plan_like_epic', { 0: like.epic })] : []),
  ];
  const starts = STARTS[target.tracker];
  return (
    <div className="space-y-1">
      <p className="text-text-secondary flex flex-wrap items-center gap-2 wrap-anywhere">
        {where}
        {marked}
      </p>
      {like != null && (
        <p className="text-text-secondary wrap-anywhere">
          {taken.length > 0
            ? localize('com_ui_plan_like', { 0: like.key, 1: taken.join(', ') })
            : localize('com_ui_plan_like_nothing', { 0: like.key })}
        </p>
      )}
      {starts != null && target.blocked == null && (
        <p className="text-text-secondary wrap-anywhere">{localize(starts)}</p>
      )}
      {target.cannot.length > 0 && (
        <ul className="text-text-secondary wrap-anywhere">
          {target.cannot
            .filter((code) => CANNOT[code] != null)
            .map((code) => (
              <li key={code}>{localize(CANNOT[code])}</li>
            ))}
        </ul>
      )}
      {target.blocked != null && (
        <p role="alert" className="text-status-error text-sm wrap-anywhere">
          {blockedWords(target.tracker, target.blocked, target.name)}
        </p>
      )}
      {target.unchecked === true && (
        <p className="text-text-primary wrap-anywhere">
          {localize('com_ui_plan_unchecked', { 0: tracker })}
        </p>
      )}
    </div>
  );
}

type State = 'done' | 'running' | 'waiting' | 'failed';

function Step({ state, children }: { state: State; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.25rem_1fr] items-start gap-2">
      <span className="flex h-5 items-center justify-center">
        {state === 'done' && <Check aria-hidden="true" className="text-status-success size-4" />}
        {state === 'running' && <Spinner className="size-4" />}
        {state === 'waiting' && (
          <Circle aria-hidden="true" className="text-text-secondary size-3" />
        )}
        {state === 'failed' && (
          <CircleAlert aria-hidden="true" className="text-status-error size-4" />
        )}
      </span>
      <span className="text-text-primary min-w-0 wrap-anywhere">{children}</span>
    </li>
  );
}

/** After the yes: each thing as it is made, then what was read back. */
function Progress({
  tree,
  filing,
  stopped,
}: {
  tree: PlanTreeData;
  filing: PlanFilingState;
  stopped: boolean;
}) {
  const localize = useLocalize();
  const { target, total } = filing;
  const finished = filing.finishedAt != null;
  const cards = Object.keys(filing.cards).length;
  const updated = Object.keys(filing.updated).length;
  const titleOf = (id: string) => tree.cards.find((card) => card.id === id)?.title ?? id;
  const tracker = TRACKERS[target.tracker] ?? '';
  const state = (done: boolean, running: boolean): State => {
    if (done) {
      return 'done';
    }
    if (!running) {
      return 'waiting';
    }
    return stopped ? 'failed' : 'running';
  };

  if (target.tracker === 'pages') {
    return (
      <ul className="border-border-light space-y-1.5 rounded-lg border px-3 py-2 text-sm">
        <Step state={state(filing.page != null, true)}>
          {localize('com_ui_plan_filing_saved', { 0: filing.page ?? tree.title })}
        </Step>
      </ul>
    );
  }
  const milestones = tree.milestones.length;
  const made = cards >= total.create;
  let summary = localize('com_ui_plan_filing_cards', {
    0: String(cards),
    1: String(total.create),
  });
  if (finished) {
    summary =
      total.update > 0
        ? localize('com_ui_plan_filing_created_updated', {
            0: String(cards),
            1: String(updated),
          })
        : localize('com_ui_plan_filing_created', { 0: String(cards) });
  }
  return (
    <ul className="border-border-light space-y-1.5 rounded-lg border px-3 py-2 text-sm">
      {target.newProject === true && !target.cannot.includes('no_new_project') && (
        <Step state={state(filing.project != null, true)}>
          {localize('com_ui_plan_filing_project')}
        </Step>
      )}
      {milestones > 0 && !target.cannot.includes('milestones') && !finished && (
        <Step state={state(filing.milestones >= milestones, true)}>
          {localize('com_ui_plan_filing_milestones', {
            0: String(filing.milestones),
            1: String(milestones),
          })}
        </Step>
      )}
      <Step state={state(finished, true)}>{summary}</Step>
      {total.update > 0 && !finished && (
        <Step state={state(updated >= total.update, made)}>
          {localize('com_ui_plan_filing_updates', {
            0: String(updated),
            1: String(total.update),
          })}
        </Step>
      )}
      <Step state={state(finished, made && updated >= total.update)}>
        {localize('com_ui_plan_filing_readback', { 0: tracker })}
        {finished && (
          <span className="text-text-secondary">
            {' · '}
            {filing.diff.length === 0
              ? localize('com_ui_plan_filing_matches')
              : localize('com_ui_plan_filing_differs', { 0: String(filing.diff.length) })}
          </span>
        )}
      </Step>
      {finished && filing.page != null && (
        <Step state="done">{localize('com_ui_plan_filing_page')}</Step>
      )}
      {finished && filing.diff.length > 0 && (
        <li>
          <ul className="text-text-secondary space-y-0.5 pl-7 text-xs wrap-anywhere">
            {filing.diff.map((each) => {
              const name = `${each.key} ${titleOf(each.card)}`;
              let words = localize('com_ui_plan_diff_missing', { 0: name });
              if (each.what === 'duplicate' || each.what === 'copy') {
                words = localize(
                  each.what === 'copy' ? 'com_ui_plan_diff_copy' : 'com_ui_plan_diff_duplicate',
                  { 0: name },
                );
              } else if (each.what === 'differs') {
                words = localize('com_ui_plan_diff_fields', {
                  0: name,
                  1: (each.fields ?? [])
                    .map((field) => (FIELDS[field] ? localize(FIELDS[field]) : field))
                    .join(', '),
                });
              }
              return <li key={`${each.key}-${each.what}`}>{words}</li>;
            })}
          </ul>
        </li>
      )}
    </ul>
  );
}

export default function PlanFiling({
  plan,
  tree,
  filing,
  busy,
  onUndo,
  onRetry,
}: {
  plan: Plan;
  tree: PlanTreeData;
  filing: PlanFilingState;
  busy: boolean;
  onUndo: () => void;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  const blockedWords = useBlockedWords();
  const stopped = plan.waitsFor?.kind === 'stopped';
  const { failed, undo, target } = filing;
  const stoppedAt = failed?.card && tree.cards.find((card) => card.id === failed.card)?.title;
  const left = tree.cards.filter(
    (card) =>
      card.dropped !== true && filing.cards[card.id] == null && filing.updated[card.id] == null,
  );
  const made = Object.keys(filing.cards).length > 0 || filing.page != null;
  /* For a day after filing, or after the last write of one that stopped with something there. */
  const undoable =
    plan.mine &&
    undo == null &&
    (plan.stage === 'filed' || (stopped && made)) &&
    (filing.undoUntil ?? 0) > Date.now();
  return (
    <div className="space-y-2" data-testid="plan-filing">
      <Progress tree={tree} filing={filing} stopped={stopped} />
      {failed != null && stopped && (
        <div role="alert" className="text-status-error space-y-1 text-sm wrap-anywhere">
          <p>
            {stoppedAt != null && `${localize('com_ui_plan_filing_stopped_at', { 0: stoppedAt })} `}
            {blockedWords(
              target.tracker,
              { code: failed.code, message: failed.reason },
              target.name,
            )}
          </p>
          {left.length > 0 && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_plan_filing_left', {
                0: left.map((card) => card.title).join(', '),
              })}
            </p>
          )}
        </div>
      )}
      {undo != null && (
        <div role="status" className="space-y-1 text-sm wrap-anywhere">
          {undo.finishedAt == null && undo.failed == null && (
            <p className="text-text-primary flex items-center gap-2">
              <Spinner className="size-4" />
              {localize('com_ui_plan_undoing')}
            </p>
          )}
          {undo.finishedAt != null && (
            <p className="text-text-primary">
              {localize(
                target.tracker === 'pages' && undo.closed.length > 0
                  ? 'com_ui_plan_undone_page'
                  : 'com_ui_plan_undone',
                { 0: String(undo.closed.length) },
              )}
            </p>
          )}
          {undo.kept.length > 0 && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_plan_kept', {
                0: undo.kept
                  .map(
                    (each) => `${each.key} (${WHY[each.why] ? localize(WHY[each.why]) : each.why})`,
                  )
                  .join(', '),
              })}
            </p>
          )}
          {undo.failed != null && (
            <p role="alert" className="text-status-error">
              {blockedWords(
                target.tracker,
                { code: undo.failed.code, message: undo.failed.reason },
                target.name,
              )}{' '}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-sm:min-h-11"
                disabled={busy}
                onClick={onRetry}
              >
                {localize('com_ui_plan_try_again')}
              </Button>
            </p>
          )}
        </div>
      )}
      {undoable && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 max-sm:w-full"
            disabled={busy}
            onClick={onUndo}
          >
            {localize('com_ui_plan_undo')}
          </Button>
          <p className="text-text-secondary text-xs">{localize('com_ui_plan_undo_hint')}</p>
        </div>
      )}
    </div>
  );
}
