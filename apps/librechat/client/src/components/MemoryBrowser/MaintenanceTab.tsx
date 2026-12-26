import { useState } from 'react';
import { Button, Textarea } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { formatWhen } from '~/utils';
import store from '~/store';
import { CleanupPanel } from './CleanupPanel';
import { tagText } from './tags';
import { cleanMemoryText, splitMemoryText } from './text';
import { MemoryFacts } from './MemoryCards';
import { useAnswerQuestion, useMemoryQuestions, useUndoSettlement } from './useMaintenance';
import type {
  MemoryArchive,
  MemoryQuestion,
  QuestionAnswer,
  QuestionClass,
  QuestionSide,
  SettledQuestion,
} from './types';

const CLASS_KEY: Record<QuestionClass, TranslationKeys> = {
  stale_state: 'com_memory_q_class_stale_state',
  superseded: 'com_memory_q_class_superseded',
  detail_mismatch: 'com_memory_q_class_detail_mismatch',
  real_conflict: 'com_memory_q_class_real_conflict',
  different_context: 'com_memory_q_class_different_context',
  intent_decision: 'com_memory_q_class_intent_decision',
  rule_conflict: 'com_memory_q_class_rule_conflict',
  skill_conflict: 'com_memory_q_class_skill_conflict',
  team_skill_conflict: 'com_memory_q_class_team_skill_conflict',
};

const PRIORITY_KEY: Record<0 | 1, TranslationKeys> = {
  0: 'com_memory_q_priority_0',
  1: 'com_memory_q_priority_1',
};

const OUTLINE =
  'border-border-medium text-text-primary inline-flex items-center rounded-md border px-2 py-0.5 text-xs leading-4 font-medium whitespace-nowrap';

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

/** One side of a question: which it is, when it was recorded (or, for a rule or a skill, last changed), its text as retained and its tags. */
function Side({
  side,
  label,
  testId,
  dateKey = 'com_memory_q_recorded',
}: {
  side: QuestionSide;
  label: string;
  testId: string;
  dateKey?: 'com_memory_q_recorded' | 'com_memory_q_changed';
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const parts = splitMemoryText(side.text);
  return (
    <div data-testid={testId} className="bg-surface-secondary min-w-0 rounded-lg p-3">
      <p className="text-text-secondary flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className="text-text-primary font-semibold">{label}</span>
        {side.date != null ? (
          <time dateTime={side.date}>
            {localize(dateKey, { when: formatWhen(side.date, lang) })}
          </time>
        ) : null}
      </p>
      <p
        dir="auto"
        className="text-text-primary mt-1.5 text-sm leading-relaxed break-words whitespace-pre-wrap"
      >
        {parts.sentence}
      </p>
      <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 empty:hidden">
        <MemoryFacts parts={parts} at={side.date} />
      </p>
      {side.tags.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={localize('com_memory_tags')}>
          {side.tags.map((tag) => (
            <li
              key={tag}
              title={cleanMemoryText(tag)}
              className="border-border-light text-text-secondary rounded-md border px-2 py-0.5 font-mono text-xs"
            >
              {tagText(tag, localize)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** What an answer that failed says: the question was closed meanwhile, the role may not change a rule or a skill, the skills service refused the change, or nothing changed. */
function errorKey(error: unknown): TranslationKeys {
  const status = errorStatus(error);
  if (status === 409) {
    return 'com_memory_q_closed';
  }
  if (status === 403) {
    return 'com_memory_q_forbidden';
  }
  if (status === 422) {
    return 'com_memory_q_refused';
  }
  return 'com_memory_q_error';
}

/**
 * A question about a memory against a rule or a skill: the memory, the passage it contradicts with the date it was last changed, what the answer would leave in its place,
 * and the three answers with what each does. Changing a rule goes through its proposal and changing a skill through the skills service, so both keep their history and an undo.
 */
function LibraryQuestion({
  question,
  answering,
  send,
}: {
  question: MemoryQuestion;
  answering: boolean;
  send: (given: QuestionAnswer) => void;
}) {
  const localize = useLocalize();
  const isRule = question.kind === 'rule';
  const sourceLabel = librarySourceLabel(question, localize);
  const after = isRule ? question.rule?.after : question.skill?.after;
  const newer = question.sourceNewer === true;
  const wrongLabel = localize(newer ? 'com_memory_q_memory_outdated' : 'com_memory_q_memory_wrong');
  const bothEffect: [string, TranslationKeys] = [
    localize('com_memory_q_both'),
    'com_memory_q_what_both_skill',
  ];
  const effects: Array<[string, TranslationKeys]> = [];
  if (newer) {
    effects.push([
      wrongLabel,
      isRule ? 'com_memory_q_what_outdated_rule' : 'com_memory_q_what_wrong_skill',
    ]);
  } else if (isRule) {
    effects.push([localize('com_memory_q_update_rule'), 'com_memory_q_what_update_rule']);
    effects.push([wrongLabel, 'com_memory_q_what_wrong_rule']);
  } else {
    effects.push([localize('com_memory_q_update_skill'), 'com_memory_q_what_update_skill']);
    effects.push([wrongLabel, 'com_memory_q_what_wrong_skill']);
  }
  if (newer || !isRule) {
    effects.push(bothEffect);
  }
  return (
    <>
      {newer ? (
        <p
          data-testid="memory-question-newer"
          className="border-border-medium text-text-primary mt-3 rounded-lg border px-3 py-2 text-sm text-pretty"
        >
          {localize(isRule ? 'com_memory_q_newer_rule' : 'com_memory_q_newer_skill')}
        </p>
      ) : null}
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Side
          side={question.a}
          label={localize('com_memory_q_memory')}
          testId="memory-question-a"
        />
        <Side
          side={question.b}
          label={sourceLabel}
          dateKey="com_memory_q_changed"
          testId="memory-question-b"
        />
      </div>
      {after ? (
        <div
          data-testid="memory-question-after"
          className="border-border-light mt-3 rounded-lg border p-3"
        >
          <p className="text-text-secondary text-xs">
            {localize(isRule ? 'com_memory_q_after_rule' : 'com_memory_q_after_skill')}
          </p>
          <p dir="auto" className="text-text-primary mt-1 text-sm break-words whitespace-pre-wrap">
            {cleanMemoryText(after)}
          </p>
        </div>
      ) : null}
      <ul
        className="text-text-secondary mt-3 flex flex-col gap-1 text-sm"
        data-testid="memory-question-effects"
      >
        {effects.map(([name, key]) => (
          <li key={key}>
            <span className="text-text-primary font-medium">{name}</span>
            {': '}
            {localize(key)}
          </li>
        ))}
      </ul>
      <div
        className="mt-3 flex flex-wrap gap-2"
        role="group"
        aria-label={localize('com_memory_q_answers')}
      >
        {newer ? null : (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answering}
            data-testid={isRule ? 'memory-question-update-rule' : 'memory-question-update-skill'}
            onClick={() => send({ kind: isRule ? 'update_rule' : 'update_skill' })}
          >
            {localize(isRule ? 'com_memory_q_update_rule' : 'com_memory_q_update_skill')}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={answering}
          data-testid="memory-question-memory-wrong"
          onClick={() => send({ kind: 'memory_wrong' })}
        >
          {wrongLabel}
        </Button>
        {isRule && !newer ? null : (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answering}
            data-testid="memory-question-both"
            onClick={() => send({ kind: 'both', applyRewrite: false })}
          >
            {localize('com_memory_q_both')}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          disabled={answering}
          data-testid="memory-question-later"
          onClick={() => send({ kind: 'later' })}
        >
          {localize('com_memory_q_later')}
        </Button>
      </div>
    </>
  );
}

type Editing = 'rewrite' | 'own' | null;

/** An open question with both memories and the answers, each saying what happens. "Both hold" shows the proposed rewrite and applies it only on a yes. */
function QuestionCard({ question, archive }: { question: MemoryQuestion; archive: MemoryArchive }) {
  const localize = useLocalize();
  const answer = useAnswerQuestion(archive);
  const [editing, setEditing] = useState<Editing>(null);
  const [own, setOwn] = useState('');
  const send = (given: QuestionAnswer) => answer.mutate({ id: question.id, answer: given });
  const ownText = own.trim();
  const choose = (editor: Exclude<Editing, null>) => setEditing(editing === editor ? null : editor);
  const priority = question.priority === 2 ? null : PRIORITY_KEY[question.priority];
  const kind = question.kind ?? 'memory';

  return (
    <li
      data-testid="memory-question"
      data-class={question.class}
      aria-busy={answer.isLoading}
      className="border-border-medium bg-surface-primary rounded-xl border p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={OUTLINE} data-testid="memory-question-class">
          {localize(CLASS_KEY[question.class])}
        </span>
        {priority != null ? (
          <span className={OUTLINE} data-testid="memory-question-priority">
            {localize(priority)}
          </span>
        ) : null}
        {question.undone ? (
          <span className={OUTLINE}>{localize('com_memory_q_undone')}</span>
        ) : null}
        {question.deferred ? (
          <span className={OUTLINE}>{localize('com_memory_q_deferred')}</span>
        ) : null}
      </div>
      {question.reason ? (
        <p dir="auto" className="text-text-secondary mt-2 text-sm text-pretty">
          {cleanMemoryText(question.reason)}
        </p>
      ) : null}
      {kind === 'memory' ? (
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <Side
            side={question.a}
            label={localize('com_memory_q_first')}
            testId="memory-question-a"
          />
          <Side
            side={question.b}
            label={localize('com_memory_q_second')}
            testId="memory-question-b"
          />
        </div>
      ) : (
        <LibraryQuestion question={question} answering={answer.isLoading} send={send} />
      )}

      {kind === 'memory' ? (
        <div
          className="mt-3 flex flex-wrap gap-2"
          role="group"
          aria-label={localize('com_memory_q_answers')}
        >
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answer.isLoading}
            data-testid="memory-question-keep-a"
            onClick={() => send({ kind: 'keep_a' })}
          >
            {localize('com_memory_q_keep_first')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answer.isLoading}
            data-testid="memory-question-keep-b"
            onClick={() => send({ kind: 'keep_b' })}
          >
            {localize('com_memory_q_keep_second')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answer.isLoading}
            aria-expanded={question.proposedRewrite ? editing === 'rewrite' : undefined}
            data-testid="memory-question-both"
            onClick={() =>
              question.proposedRewrite
                ? choose('rewrite')
                : send({ kind: 'both', applyRewrite: false })
            }
          >
            {localize('com_memory_q_both')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={answer.isLoading}
            aria-expanded={editing === 'own'}
            data-testid="memory-question-own"
            onClick={() => choose('own')}
          >
            {localize('com_memory_q_own')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            disabled={answer.isLoading}
            data-testid="memory-question-later"
            onClick={() => send({ kind: 'later' })}
          >
            {localize('com_memory_q_later')}
          </Button>
        </div>
      ) : null}

      {editing === 'rewrite' && question.proposedRewrite ? (
        <div
          data-testid="memory-question-rewrite"
          className="border-border-light mt-3 rounded-lg border p-3"
        >
          <p className="text-text-secondary text-xs">{localize('com_memory_q_rewrite_title')}</p>
          <p dir="auto" className="text-text-primary mt-1 text-sm break-words whitespace-pre-wrap">
            {cleanMemoryText(question.proposedRewrite)}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              className="min-h-11"
              disabled={answer.isLoading}
              data-testid="memory-question-rewrite-apply"
              onClick={() => send({ kind: 'both', applyRewrite: true })}
            >
              {localize('com_memory_q_rewrite_apply')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={answer.isLoading}
              data-testid="memory-question-rewrite-keep"
              onClick={() => send({ kind: 'both', applyRewrite: false })}
            >
              {localize('com_memory_q_rewrite_keep')}
            </Button>
          </div>
        </div>
      ) : null}

      {editing === 'own' ? (
        <div className="mt-3">
          <label className="block">
            <span className="text-text-secondary text-xs">
              {localize('com_memory_q_own_label')}
            </span>
            <Textarea
              value={own}
              onChange={(event) => setOwn(event.target.value)}
              maxLength={4000}
              rows={3}
              data-testid="memory-question-own-text"
              className="mt-1 w-full"
            />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              className="min-h-11"
              disabled={answer.isLoading || ownText === ''}
              data-testid="memory-question-own-save"
              onClick={() => send({ kind: 'own', text: ownText })}
            >
              {localize('com_memory_q_own_save')}
            </Button>
          </div>
        </div>
      ) : null}

      {answer.isError ? (
        <p
          role="alert"
          data-testid="memory-question-error"
          className="text-status-error mt-3 text-sm"
        >
          {localize(errorKey(answer.error))}
        </p>
      ) : null}
    </li>
  );
}

/** What a question about a rule or a skill compares the memory with, as a person reads it: "Rule in <file>", "Skill <name>" or "Team skill <name>". */
function librarySourceLabel(
  question: Pick<MemoryQuestion | SettledQuestion, 'kind' | 'rule' | 'skill'>,
  localize: ReturnType<typeof useLocalize>,
): string {
  if (question.kind === 'rule') {
    return localize('com_memory_q_rule_in', { file: question.rule?.target ?? '' });
  }
  return localize(
    question.skill?.scope === 'team' ? 'com_memory_q_team_skill_in' : 'com_memory_q_skill_in',
    { name: question.skill?.name ?? '' },
  );
}

/**
 * A question the cleanup's second look closed because the two texts are no contradiction: both sides are shown as they were asked (no memory was put away, so there is no "put away" and no
 * "kept"), and Undo reopens the question.
 */
function DismissedRow({ item, archive }: { item: SettledQuestion; archive: MemoryArchive }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const undo = useUndoSettlement(archive);
  const library = item.kind === 'rule' || item.kind === 'skill';
  return (
    <li
      data-testid="memory-dismissed"
      className="border-border-medium bg-surface-primary rounded-xl border p-4"
    >
      <p className="text-text-secondary flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className={OUTLINE}>{localize('com_memory_w_dismissed')}</span>
        <time dateTime={item.settled.at}>
          {localize('com_memory_w_dismissed_when', { when: formatWhen(item.settled.at, lang) })}
        </time>
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Side
          side={item.a}
          label={localize(library ? 'com_memory_q_memory' : 'com_memory_q_first')}
          testId="memory-dismissed-a"
        />
        <Side
          side={item.b}
          label={library ? librarySourceLabel(item, localize) : localize('com_memory_q_second')}
          testId="memory-dismissed-b"
          dateKey={library ? 'com_memory_q_changed' : 'com_memory_q_recorded'}
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={undo.isLoading}
          disabled={undo.isLoading}
          data-testid="memory-dismissed-undo"
          onClick={() => undo.mutate(item.id)}
        >
          {localize('com_memory_w_undo')}
        </Button>
        {undo.isError ? (
          <p
            role="alert"
            data-testid="memory-dismissed-error"
            className="text-status-error text-sm"
          >
            {localize('com_memory_w_error')}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/** What the cleanup put away by itself, with the memory that replaced it and an undo. */
function SettledRow({ item, archive }: { item: SettledQuestion; archive: MemoryArchive }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const undo = useUndoSettlement(archive);
  const away = item.settled.side === 'a' ? item.a : item.b;
  const kept = item.settled.side === 'a' ? item.b : item.a;
  if (item.source === 'recheck') {
    return <DismissedRow item={item} archive={archive} />;
  }
  return (
    <li
      data-testid="memory-settled"
      className="border-border-medium bg-surface-primary rounded-xl border p-4"
    >
      <p className="text-text-secondary flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className={OUTLINE}>
          {localize(
            item.source === 'correction' ? 'com_memory_w_correction' : CLASS_KEY[item.class],
          )}
        </span>
        <time dateTime={item.settled.at}>
          {localize('com_memory_w_when', { when: formatWhen(item.settled.at, lang) })}
        </time>
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Side side={away} label={localize('com_memory_w_away')} testId="memory-settled-away" />
        <Side
          side={kept}
          label={localize('com_memory_w_kept')}
          testId="memory-settled-kept"
          dateKey={
            item.source === 'rule' || item.source === 'skill'
              ? 'com_memory_q_changed'
              : 'com_memory_q_recorded'
          }
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={undo.isLoading}
          disabled={undo.isLoading}
          data-testid="memory-settled-undo"
          onClick={() => undo.mutate(item.id)}
        >
          {localize('com_memory_w_undo')}
        </Button>
        {undo.isError ? (
          <p role="alert" data-testid="memory-settled-error" className="text-status-error text-sm">
            {localize('com_memory_w_error')}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The Maintenance tab (docs/develop/decisions.md, 2026-12-19): the questions about memories that cannot both hold, what the cleanup did this week with an undo
 * per item, and the cleanup itself (last and next run, the schedule read only, Clean now). The group archive's tab is the administrators', and the
 * group archive is cleaned by its schedule only, so it has no Clean now.
 */
export function MaintenanceTab({
  archive,
  questions,
}: {
  archive: MemoryArchive;
  questions: ReturnType<typeof useMemoryQuestions>;
}) {
  const localize = useLocalize();
  const { query, open, openCount, settled, settledCount, dismissedCount } = questions;
  return (
    <div data-testid="memory-maintenance" className="flex flex-col gap-8">
      <section aria-label={localize('com_memory_q_title')} data-testid="memory-questions">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-base font-semibold">{localize('com_memory_q_title')}</h3>
          {openCount != null ? (
            <span
              className="text-text-secondary text-sm tabular-nums"
              data-testid="memory-questions-count"
            >
              {localize(openCount === 1 ? 'com_memory_q_count_one' : 'com_memory_q_count_other', {
                count: openCount,
              })}
            </span>
          ) : null}
        </div>
        <p className="text-text-secondary mt-1 mb-3 text-sm text-pretty">
          {localize('com_memory_q_intro')}
        </p>
        {query.isLoading ? <Loading label={localize('com_memory_loading')} /> : null}
        {query.isError ? (
          <div
            role="alert"
            className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
          >
            <p>{localize('com_memory_q_unreadable')}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => query.refetch()}>
              {localize('com_memory_retry')}
            </Button>
          </div>
        ) : null}
        {openCount === 0 ? (
          <p
            data-testid="memory-questions-empty"
            className="bg-surface-secondary text-text-secondary rounded-xl px-4 py-5 text-sm"
          >
            {localize('com_memory_q_empty')}
          </p>
        ) : null}
        {open.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {open.map((question) => (
              <QuestionCard key={question.id} question={question} archive={archive} />
            ))}
          </ul>
        ) : null}
        {query.hasNextPage ? (
          <Button
            type="button"
            variant="outline"
            className="mx-auto mt-5 flex"
            loading={query.isFetchingNextPage}
            onClick={() => query.fetchNextPage()}
          >
            {localize('com_memory_q_more')}
          </Button>
        ) : null}
      </section>

      <section aria-label={localize('com_memory_w_title')} data-testid="memory-week">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-base font-semibold">{localize('com_memory_w_title')}</h3>
          {settledCount > 0 || dismissedCount > 0 ? (
            <span className="text-text-secondary text-sm tabular-nums">
              {settledCount > 0
                ? localize(
                    settledCount === 1 ? 'com_memory_w_count_one' : 'com_memory_w_count_other',
                    {
                      count: settledCount,
                    },
                  )
                : null}
              {settledCount > 0 && dismissedCount > 0 ? ' · ' : null}
              {dismissedCount > 0
                ? localize('com_memory_w_dismissed_count', { count: dismissedCount })
                : null}
            </span>
          ) : null}
        </div>
        <p className="text-text-secondary mt-1 mb-3 text-sm text-pretty">
          {localize('com_memory_w_intro')}
        </p>
        {settled.length === 0 && !query.isLoading && !query.isError ? (
          <p
            data-testid="memory-week-empty"
            className="bg-surface-secondary text-text-secondary rounded-xl px-4 py-5 text-sm"
          >
            {localize('com_memory_w_empty')}
          </p>
        ) : null}
        {settled.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {settled.map((item) => (
              <SettledRow key={item.id} item={item} archive={archive} />
            ))}
          </ul>
        ) : null}
      </section>

      {archive === 'mine' ? <CleanupPanel /> : null}
    </div>
  );
}
