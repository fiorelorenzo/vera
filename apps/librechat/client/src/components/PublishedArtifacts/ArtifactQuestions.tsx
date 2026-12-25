import { useId, useRef, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { Link } from 'react-router-dom';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import { CardButton, CardChip, CardFailure, CardFrame } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import type { ArtifactDelivery, ArtifactQuestion, PublishedArtifactTicket } from './types';
import { useArtifactAnswers } from './usePublishedArtifacts';
import type { TranslationKeys } from '~/hooks';
import type { LocalizeFunction } from '~/common';
import store from '~/store';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** What an open answer may be (the artifacts service refuses a longer one). */
const ANSWER_MAX_CHARS = 600;

/** What each way the answers can have ended is told as. */
const OUTCOME_TEXT: Record<'sent' | 'none' | 'gone' | 'unsent' | 'partial', TranslationKeys> = {
  sent: 'com_artifacts_answers_sent',
  none: 'com_artifacts_answers_no_conversation',
  gone: 'com_artifacts_answers_gone',
  unsent: 'com_artifacts_answers_not_sent',
  partial: 'com_artifacts_answers_partial',
};

/**
 * The person's answers as a message they can send themselves: where the artifact could not post them into its conversation,
 * the page offers these words ready, one tap from the composer.
 */
export function answersPrompt(
  localize: LocalizeFunction,
  artifact: Pick<PublishedArtifactTicket, 'slug' | 'title' | 'questions'>,
): string {
  const lines = artifact.questions
    .map((q, index) => ({ q, index }))
    .filter(({ q }) => q.optional !== true || q.answer != null)
    .map(({ q, index }) => `${index + 1}. ${q.text}\n\u2192 ${q.answer?.value ?? ''}`);
  const intro = localize('com_artifacts_prompt_intro', {
    title: artifact.title,
    slug: artifact.slug,
  });
  return `${intro}\n\n${lines.join('\n')}`;
}

/** The conversation the answers go back into, or a new one when there is none (or it is gone), with the answers ready to send. */
export function answersPromptHref(
  prompt: string,
  conversationId: string | undefined,
  delivery: ArtifactDelivery | undefined,
): string {
  const chat = conversationId != null && delivery !== 'gone' ? `/c/${conversationId}` : '/c/new';
  return `${chat}?prompt=${encodeURIComponent(prompt)}`;
}

function Choice({
  question,
  labelId,
  disabled,
  saving,
  onPick,
}: {
  question: ArtifactQuestion;
  labelId: string;
  disabled: boolean;
  /** The option whose answer is on its way: the V draws in it. */
  saving?: string;
  onPick: (value: string) => void;
}) {
  return (
    <div role="group" aria-labelledby={labelId} className="mt-2 flex flex-wrap gap-2">
      {(question.options ?? []).map((option) => {
        const chosen = question.answer?.value === option;
        return (
          <CardButton
            key={option}
            intent={chosen ? 'primary' : 'secondary'}
            aria-pressed={chosen}
            disabled={disabled && saving !== option}
            loading={saving === option}
            onClick={() => {
              if (!chosen) {
                onPick(option);
              }
            }}
            data-testid={`artifact-option-${question.id}`}
            className="text-left [overflow-wrap:anywhere] whitespace-normal"
          >
            {chosen ? <Check className="mr-1.5 size-4 shrink-0" aria-hidden="true" /> : null}
            {option}
          </CardButton>
        );
      })}
    </div>
  );
}

/**
 * What a person an artifact is shared with sees of one question: the answer the owner gave, as text, or that there is none
 * yet. No button, no field: only the owner answers, and the server refuses anyone else, so nothing here pretends to be a control.
 */
function ReadOnlyAnswer({ question }: { question: ArtifactQuestion }) {
  const localize = useLocalize();
  const value = question.answer?.value;
  if (value == null) {
    return (
      <p
        data-testid={`artifact-readonly-${question.id}`}
        className="text-text-secondary mt-2 text-sm"
      >
        {localize('com_artifacts_answer_none')}
      </p>
    );
  }
  return (
    <p
      data-testid={`artifact-readonly-${question.id}`}
      className="text-text-primary mt-2 flex items-start gap-1.5 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
    >
      <Check className="text-status-success mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span>{value}</span>
    </p>
  );
}

function OpenAnswer({
  question,
  labelId,
  disabled,
  busy,
  onSave,
}: {
  question: ArtifactQuestion;
  labelId: string;
  disabled: boolean;
  busy: boolean;
  onSave: (value: string) => void;
}) {
  const localize = useLocalize();
  const saved = question.answer?.value ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const clean = value.trim();
  return (
    <form
      className="mt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (clean !== '' && clean !== saved) {
          onSave(clean);
          setDraft(null);
        }
      }}
    >
      <textarea
        rows={3}
        maxLength={ANSWER_MAX_CHARS}
        value={value}
        disabled={disabled}
        aria-labelledby={labelId}
        placeholder={localize('com_artifacts_answer_placeholder')}
        onChange={(event) => setDraft(event.target.value)}
        data-testid={`artifact-input-${question.id}`}
        className={cn(
          'border-border-medium bg-surface-primary text-text-primary w-full resize-y rounded-md border px-3 py-2 text-base',
          'motion-safe:transition-colors motion-safe:duration-150',
          'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none disabled:opacity-60',
        )}
      />
      <div className="mt-2 flex items-center gap-3">
        <CardButton
          type="submit"
          intent="primary"
          disabled={disabled || clean === '' || clean === saved}
          loading={busy}
          data-testid={`artifact-save-${question.id}`}
        >
          {localize('com_artifacts_answer_save')}
        </CardButton>
        {saved !== '' && clean === saved ? (
          <span role="status" className="text-status-success flex items-center gap-1 text-sm">
            <Check className="size-4" aria-hidden="true" />
            {localize('com_artifacts_answer_saved')}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/**
 * What an artifact asks, answered under its page: each question a set of buttons to pick from or a text to write,
 * "N of M answered" in the header, and, once the last is in, where the answers went. The answers are recorded as they are
 * given; the one that completes the artifact is posted into the conversation it was published from by the head, and when that
 * cannot be done the same words are offered as a message to send.
 */
export default function ArtifactQuestions({ artifact }: { artifact: PublishedArtifactTicket }) {
  const localize = useLocalize();
  const base = useId();
  const panelId = `${base}-panel`;
  const titleId = `${base}-title`;
  const lang = useRecoilValue(store.lang);
  const { answer, resend } = useArtifactAnswers(artifact.slug, lang);
  /**
   * Open while the person still has something to do here: a required question unanswered, or the answers of a page with optional
   * ones ready to send. Closed for a reader, once posted, and once everything is answered. Decided once per artifact.
   */
  const [open, setOpen] = useState(
    () =>
      artifact.role !== 'reader' &&
      artifact.postedAt == null &&
      (!artifact.complete || (!artifact.allAnswered && artifact.conversationId != null)),
  );
  const toggle = useRef<HTMLButtonElement>(null);
  const [delivery, setDelivery] = useState<ArtifactDelivery | undefined>(undefined);
  const readOnly = artifact.role === 'reader';
  const final = artifact.postedAt != null;
  const busy = answer.isLoading || resend.isLoading;
  const prompt = answersPrompt(localize, artifact);
  const href = answersPromptHref(prompt, artifact.conversationId, delivery);

  const give = (id: string, value: string) =>
    answer.mutate({ [id]: value }, { onSuccess: (result) => setDelivery(result.delivery) });

  /** What answers one question: the person's own controls, or, for a reader, the owner's answer as text. */
  const control = (question: ArtifactQuestion, labelId: string) => {
    if (readOnly) {
      return <ReadOnlyAnswer question={question} />;
    }
    if (question.kind === 'choice') {
      return (
        <Choice
          question={question}
          labelId={labelId}
          disabled={final || busy}
          saving={saving}
          onPick={(value) => give(question.id, value)}
        />
      );
    }
    return (
      <OpenAnswer
        question={question}
        labelId={labelId}
        disabled={final}
        busy={busy}
        onSave={(value) => give(question.id, value)}
      />
    );
  };

  let outcome: 'sent' | 'none' | 'gone' | 'unsent' | 'partial' | null = null;
  if (artifact.complete && !readOnly) {
    if (final || delivery === 'sent') {
      outcome = 'sent';
    } else if (artifact.conversationId == null || delivery === 'none') {
      outcome = 'none';
    } else if (!artifact.allAnswered && delivery == null) {
      outcome = 'partial';
    } else {
      outcome = delivery === 'gone' ? 'gone' : 'unsent';
    }
  }
  const sendLabel =
    outcome === 'partial' ? 'com_artifacts_answers_send_partial' : 'com_artifacts_answers_send';

  /** Waiting while something is still asked of the person, working while an answer is saved, and done once everything is answered or posted. */
  const state: CardState = (() => {
    if (answer.isError || resend.isError) {
      return 'failed';
    }
    if (busy) {
      return 'working';
    }
    return artifact.complete && (final || artifact.allAnswered) ? 'done' : 'waiting';
  })();
  const saving = answer.isLoading
    ? (Object.values(answer.variables ?? {})[0] as string | undefined)
    : undefined;

  return (
    <CardFrame
      bare
      motionKey={open}
      state={state}
      tone={readOnly ? 'closed' : undefined}
      labelledBy={titleId}
      testId="artifact-questions"
      data-open={open}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
          toggle.current?.focus();
        }
      }}
      className={cn(
        'pointer-events-auto absolute z-10 flex min-h-0 flex-col overflow-hidden p-0',
        /** Placed in the shell's frame (16px side and 20px top inset on a phone, 24px from 768px), one sheet padding in from its corner. */
        open
          ? 'inset-x-0 bottom-0 max-h-[60%] rounded-t-xl md:inset-x-auto md:right-12 md:bottom-12 md:max-h-[70%] md:w-full md:max-w-lg md:rounded-xl'
          : /** A pill at its own height, and still a card's corners while the glide has it taller. */
            'right-8 bottom-9 max-w-[calc(100%-4rem)] rounded-3xl md:right-12 md:bottom-12',
      )}
    >
      <button
        ref={toggle}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        data-testid="artifact-questions-toggle"
        className={cn(
          'hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 shrink-0 items-center gap-2 text-left focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset motion-safe:transition-colors motion-safe:[transition-duration:120ms]',
          open ? 'w-full px-4' : 'rounded-full px-4',
        )}
      >
        <ChevronDown
          className={cn(
            'text-text-secondary size-4 shrink-0 motion-safe:transition-transform motion-safe:[transition-duration:120ms]',
            open ? '' : 'rotate-180',
          )}
          aria-hidden="true"
        />
        <span id={titleId} className="text-text-primary text-sm font-semibold">
          {localize('com_artifacts_questions_title')}
        </span>
        {artifact.total > 0 ? (
          <>
            {open ? null : (
              <span aria-hidden="true" className="text-text-secondary text-xs">
                {'\u00b7'}
              </span>
            )}
            <CardChip
              state={artifact.complete ? 'done' : 'waiting'}
              testId="artifact-answered"
              className={open ? 'ml-auto' : undefined}
              label={localize('com_artifacts_answered', {
                answered: artifact.answered,
                total: artifact.total,
              })}
            />
          </>
        ) : null}
      </button>

      <div
        id={panelId}
        hidden={!open}
        className="border-border-light min-h-0 overflow-y-auto border-t px-4 md:px-5"
      >
        {readOnly ? (
          <p data-testid="artifact-read-only-note" className="text-text-secondary pb-1 text-xs">
            {localize('com_artifacts_read_only_note')}
          </p>
        ) : null}
        <ol className="flex flex-col">
          {artifact.questions.map((question) => {
            const labelId = `${base}-${question.id}`;
            return (
              <li
                key={question.id}
                data-testid={`artifact-question-${question.id}`}
                className="border-border-light border-b py-3 last:border-b-0"
              >
                <p
                  id={labelId}
                  className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]"
                >
                  {question.text}
                  {question.optional === true ? (
                    <span
                      data-testid={`artifact-optional-${question.id}`}
                      className="text-text-secondary ml-2 text-xs font-normal"
                    >
                      {localize('com_artifacts_question_optional')}
                    </span>
                  ) : null}
                </p>
                {control(question, labelId)}
              </li>
            );
          })}
        </ol>

        {answer.isError || resend.isError ? (
          <CardFailure testId="artifact-answer-error">
            {localize('com_artifacts_answer_error')}
          </CardFailure>
        ) : null}

        {outcome != null ? (
          <div
            role="status"
            data-testid={`artifact-outcome-${outcome}`}
            className="border-border-light bg-surface-secondary text-text-primary mt-1 mb-2 flex flex-col items-start gap-2 rounded-xl border px-4 py-3 text-sm"
          >
            <p>{localize(OUTCOME_TEXT[outcome])}</p>
            <div className="flex flex-wrap gap-2">
              {outcome === 'unsent' || outcome === 'partial' ? (
                <CardButton
                  intent="primary"
                  disabled={busy && !resend.isLoading}
                  loading={resend.isLoading}
                  onClick={() =>
                    resend.mutate(undefined, { onSuccess: (r) => setDelivery(r.delivery) })
                  }
                  data-testid="artifact-resend"
                >
                  {localize(resend.isLoading ? 'com_artifacts_answers_sending' : sendLabel)}
                </CardButton>
              ) : null}
              {outcome === 'sent' && artifact.conversationId != null ? (
                <Button asChild variant="secondary">
                  <Link to={`/c/${artifact.conversationId}`} data-testid="artifact-open-chat">
                    {localize('com_artifacts_answers_open_chat')}
                  </Link>
                </Button>
              ) : null}
              {outcome !== 'sent' ? (
                <Button asChild variant="secondary">
                  <Link to={href} data-testid="artifact-open-message">
                    {localize('com_artifacts_answers_open_message')}
                  </Link>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </CardFrame>
  );
}
