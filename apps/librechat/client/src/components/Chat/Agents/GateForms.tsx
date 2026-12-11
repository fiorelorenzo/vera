/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The two things an agent can put to the person while it works, answered where the person already is (LOR-1117): the task panel.
 *
 *   plan   the agent planned in its read-only plan mode and waits for the person: read the plan, approve it or say what to change
 *   ask    the agent's own question (omp's `ask` tool): its form drawn natively, a group of options with a free-text "Other", a field, a
 *          deck of yes-or-no cards, answered with the form's values or skipped
 *
 * Each is a gate of the gate store (`kind: "plan"` and `"ask"`), so it outlives a restart of any service; what the person is shown is read from the
 * gate on demand (`gateForm`) and the answer goes through the head's own route (`answerForm`), never through the chat voice's model. The agent's
 * HTML is parsed into text and controls (`askForm.ts`) and drawn with this app's own components: none of it is put in the page. A form that asks
 * for a secret never gets here: the supervisor refuses it before it is shown.
 *
 * Built for a phone first: one column, a 44 px row for every option, the buttons under the words, nothing that scrolls sideways.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '@librechat/client';
import { CardButton, CardFailure } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { InlineMark } from '~/components/Loading';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { TenantRunActionError, useTenantRunActions } from '~/hooks/useTenantRuns';
import type { TenantFormAnswer, TenantGateForm, TenantRun } from '~/hooks/useTenantRuns';
import { cn } from '~/utils';
import {
  askProblems,
  buildAskData,
  hasControls,
  initialAskState,
  parseAskForm,
  type AskBlock,
  type AskChoice,
  type AskField,
  type AskProblem,
  type AskState,
  type ParsedAskForm,
} from './askForm';

/** What a refused answer says, by the reason the head gave. Anything not listed is the generic line. */
const ERROR_KEY: Record<string, TranslationKeys> = {
  stale: 'com_ui_tenant_task_error_gone',
  answered: 'com_ui_tenant_task_error_gone',
  expired: 'com_ui_tenant_task_error_gone',
  gone: 'com_ui_tenant_task_error_gone',
  'not-found': 'com_ui_tenant_task_error_gone',
  'no-gate': 'com_ui_tenant_task_error_gone',
  unreachable: 'com_ui_tenant_task_error_unreachable',
};
const errorKeyOf = (error: unknown): TranslationKeys =>
  (error instanceof TenantRunActionError ? ERROR_KEY[error.code] : undefined) ??
  'com_ui_tenant_task_error_generic';

/** How long the buttons stay off after an answer landed: the run's list refetches within the 3 s live poll. */
const SETTLE_MS = 4000;

const PROBLEM_KEY: Record<AskProblem, TranslationKeys> = {
  required: 'com_ui_agent_ask_problem_required',
  number: 'com_ui_agent_ask_problem_number',
  min: 'com_ui_agent_ask_problem_min',
  max: 'com_ui_agent_ask_problem_max',
  minlength: 'com_ui_agent_ask_problem_minlength',
  maxlength: 'com_ui_agent_ask_problem_maxlength',
  pattern: 'com_ui_agent_ask_problem_pattern',
  email: 'com_ui_agent_ask_problem_email',
  url: 'com_ui_agent_ask_problem_url',
};

const inputClass =
  'min-h-11 w-full rounded-lg border border-border-medium bg-surface-primary px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary disabled:opacity-60';

/** What the gate reads from the head: loading, loaded, or why it could not be. */
function useGateForm(identifier: string, gateId: string, kind: TenantGateForm['kind']) {
  const { gateForm } = useTenantRunActions();
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; key: TranslationKeys }
    | { status: 'ready'; form: TenantGateForm['form'] }
  >({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    gateForm(identifier, gateId)
      .then((got) => {
        if (!cancelled) {
          setState(
            got.kind === kind
              ? { status: 'ready', form: got.form }
              : { status: 'error', key: 'com_ui_tenant_task_error_generic' },
          );
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: 'error', key: errorKeyOf(error) });
        }
      });
    return () => {
      cancelled = true;
    };
    // `gateForm` is rebuilt with the token only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identifier, gateId, kind]);
  return state;
}

/** The answer's own promise: pending, the settling that follows a landed answer, and the error. */
function useAnswering(identifier: string, gateId: string) {
  const { answerForm } = useTenantRunActions();
  const [pending, setPending] = useState(false);
  const [settling, setSettling] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKeys | null>(null);
  useEffect(() => {
    if (!settling) {
      return undefined;
    }
    const timer = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling]);
  const give = (answer: TenantFormAnswer) => {
    setPending(true);
    setErrorKey(null);
    answerForm(identifier, gateId, answer)
      .then(() => setSettling(true))
      .catch((error: unknown) => setErrorKey(errorKeyOf(error)))
      .finally(() => setPending(false));
  };
  return { give, pending, busy: pending || settling, errorKey };
}

function Status({ children, tone }: { children: ReactNode; tone?: 'error' }) {
  if (tone === 'error') {
    return <CardFailure>{children}</CardFailure>;
  }
  return (
    <p className="text-text-secondary mt-3 flex items-start gap-1.5 text-xs" role="status">
      <span>{children}</span>
    </p>
  );
}

function Loading({ text }: { text: string }) {
  return (
    <div className="text-text-secondary mt-3 flex items-center gap-1.5 text-xs" role="status">
      <InlineMark className="size-3" />
      {text}
    </div>
  );
}

// --- the plan ----------------------------------------------------------------------------------------------------------------------------------------

export function PlanGate({ run, gateId }: { run: Pick<TenantRun, 'identifier'>; gateId: string }) {
  const localize = useLocalize();
  const feedbackId = useId();
  const loaded = useGateForm(run.identifier, gateId, 'plan');
  const { give, pending, busy, errorKey } = useAnswering(run.identifier, gateId);
  const [refining, setRefining] = useState(false);
  const [feedback, setFeedback] = useState('');

  if (loaded.status === 'loading') {
    return <Loading text={localize('com_ui_agent_plan_loading')} />;
  }
  if (loaded.status === 'error') {
    return (
      <Status tone="error">
        {localize(
          loaded.key === 'com_ui_tenant_task_error_gone' ? loaded.key : 'com_ui_agent_plan_error',
        )}
      </Status>
    );
  }
  const title = loaded.form.title?.trim() || null;
  return (
    <div className="mt-3" data-testid="plan-gate">
      <h4 className="text-text-secondary mb-2 text-xs font-semibold tracking-wide uppercase">
        {localize('com_ui_agent_plan_title')}
        {title != null && <span className="ml-1.5 tracking-normal normal-case">{title}</span>}
      </h4>
      <div
        className="markdown prose message-content dark:prose-invert light border-border-light bg-surface-primary text-text-primary max-h-[50vh] max-w-none min-w-0 overflow-y-auto rounded-lg border px-3 py-2 text-sm [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto"
        data-testid="plan-text"
        tabIndex={0}
      >
        {/* The plan is the agent's text and untrusted: MarkdownLite turns no raw HTML into elements. */}
        <MarkdownLite content={loaded.form.plan ?? ''} codeExecution={false} />
      </div>
      {refining ? (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (feedback.trim() !== '') {
              give({ action: 'refine', feedback: feedback.trim() });
            }
          }}
        >
          <label htmlFor={feedbackId} className="text-text-primary text-sm font-medium">
            {localize('com_ui_agent_plan_feedback_label')}
          </label>
          <textarea
            id={feedbackId}
            value={feedback}
            rows={3}
            maxLength={4000}
            disabled={busy}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder={localize('com_ui_agent_plan_feedback_placeholder')}
            className={cn(inputClass, 'resize-none')}
          />
          <div className="flex flex-wrap gap-2">
            <CardButton
              type="submit"
              intent="primary"
              loading={pending}
              disabled={(busy && !pending) || feedback.trim() === ''}
            >
              {localize('com_ui_agent_plan_feedback_send')}
            </CardButton>
            <CardButton disabled={busy} onClick={() => setRefining(false)}>
              {localize('com_ui_agent_plan_feedback_back')}
            </CardButton>
          </div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <CardButton
            intent="approve"
            loading={pending}
            disabled={busy && !pending}
            onClick={() => give({ action: 'approve' })}
          >
            {localize('com_ui_agent_plan_approve')}
          </CardButton>
          <CardButton disabled={busy} onClick={() => setRefining(true)}>
            {localize('com_ui_agent_plan_refine')}
          </CardButton>
        </div>
      )}
      {errorKey != null && <Status tone="error">{localize(errorKey)}</Status>}
    </div>
  );
}

// --- the agent's question ----------------------------------------------------------------------------------------------------------------------------

function ChoiceControl({
  choice,
  state,
  problem,
  disabled,
  onChange,
}: {
  choice: AskChoice;
  state: AskState;
  problem: AskProblem | null;
  disabled: boolean;
  onChange: (next: AskState) => void;
}) {
  const localize = useLocalize();
  const legendId = useId();
  const otherState = state.other[choice.name] ?? { on: false, text: '' };
  const values = choice.multi
    ? (state.multi[choice.name] ?? [])
    : [state.single[choice.name] ?? ''];

  const pick = (value: string, on: boolean) => {
    if (choice.multi) {
      const now = new Set(state.multi[choice.name] ?? []);
      if (on) {
        now.add(value);
      } else {
        now.delete(value);
      }
      onChange({ ...state, multi: { ...state.multi, [choice.name]: [...now] } });
    } else {
      onChange({
        ...state,
        single: { ...state.single, [choice.name]: value },
        other: { ...state.other, [choice.name]: { ...otherState, on: false } },
      });
    }
  };
  const setOther = (next: { on: boolean; text: string }) =>
    onChange({
      ...state,
      other: { ...state.other, [choice.name]: next },
      ...(next.on && !choice.multi ? { single: { ...state.single, [choice.name]: '' } } : {}),
    });

  const kind = choice.multi ? 'checkbox' : 'radio';
  const row =
    'flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border-light px-3 py-2.5 text-sm text-text-primary has-[:checked]:border-border-xheavy has-[:checked]:bg-surface-secondary has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60';

  return (
    <fieldset
      className="m-0 min-w-0 border-0 p-0"
      aria-labelledby={choice.label != null ? legendId : undefined}
      data-testid="ask-choice"
      data-name={choice.name}
    >
      {choice.label != null && (
        <legend
          id={legendId}
          className="text-text-primary mb-1.5 p-0 text-sm font-medium [overflow-wrap:anywhere]"
        >
          {choice.label}
        </legend>
      )}
      {choice.list ? (
        <select
          name={choice.name}
          multiple={choice.multi}
          disabled={disabled}
          aria-labelledby={choice.label != null ? legendId : undefined}
          aria-invalid={problem != null}
          value={choice.multi ? values : values[0]}
          onChange={(event) =>
            onChange(
              choice.multi
                ? {
                    ...state,
                    multi: {
                      ...state.multi,
                      [choice.name]: [...event.target.selectedOptions].map((o) => o.value),
                    },
                  }
                : { ...state, single: { ...state.single, [choice.name]: event.target.value } },
            )
          }
          className={cn(inputClass, choice.multi && 'min-h-32')}
        >
          {!choice.multi && <option value="" />}
          {choice.options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <div className="flex flex-col gap-2">
          {choice.options.map((option) => (
            <label key={option.value} className={row}>
              <input
                type={kind}
                name={choice.name}
                value={option.value}
                checked={values.includes(option.value) && !(otherState.on && !choice.multi)}
                disabled={disabled || option.disabled}
                onChange={(event) => pick(option.value, event.target.checked)}
                className="mt-0.5 size-4 shrink-0"
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">{option.label}</span>
            </label>
          ))}
          {choice.other && (
            <div className={cn(row, 'flex-wrap')}>
              <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3">
                <input
                  type={kind}
                  name={choice.name}
                  checked={otherState.on}
                  disabled={disabled}
                  onChange={(event) => setOther({ ...otherState, on: event.target.checked })}
                  className="mt-0.5 size-4 shrink-0"
                />
                <span>{localize('com_ui_agent_ask_custom')}</span>
              </label>
              <input
                type="text"
                value={otherState.text}
                disabled={disabled}
                maxLength={2000}
                aria-label={localize('com_ui_agent_ask_other_placeholder')}
                placeholder={localize('com_ui_agent_ask_other_placeholder')}
                onFocus={() => (otherState.on ? undefined : setOther({ ...otherState, on: true }))}
                onChange={(event) => setOther({ on: true, text: event.target.value })}
                className={cn(inputClass, 'basis-full')}
              />
            </div>
          )}
        </div>
      )}
      {problem != null && (
        <p className="text-status-error mt-1 text-xs" role="alert">
          {localize(PROBLEM_KEY[problem])}
        </p>
      )}
    </fieldset>
  );
}

function FieldControl({
  field,
  value,
  problem,
  disabled,
  onChange,
}: {
  field: AskField;
  value: string;
  problem: AskProblem | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const common = {
    id,
    name: field.name,
    value,
    disabled,
    required: field.required,
    placeholder: field.placeholder ?? undefined,
    'aria-invalid': problem != null,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    className: inputClass,
  };
  return (
    <div data-testid="ask-field" data-name={field.name}>
      <label
        htmlFor={id}
        className="text-text-primary mb-1.5 block text-sm font-medium [overflow-wrap:anywhere]"
      >
        {field.label}
      </label>
      {field.type === 'textarea' ? (
        <textarea {...common} rows={3} className={cn(inputClass, 'resize-none')} />
      ) : (
        // Typed in as text and checked here: a browser's own number and date widgets differ and block a value the form allows.
        <input
          {...common}
          type={field.type === 'number' ? 'text' : field.type}
          inputMode={field.type === 'number' ? 'decimal' : undefined}
        />
      )}
      {problem != null && (
        <p className="text-status-error mt-1 text-xs" role="alert">
          {localize(PROBLEM_KEY[problem])}
        </p>
      )}
    </div>
  );
}

function DeckControl({
  deck,
  state,
  disabled,
  onChange,
}: {
  deck: Extract<AskBlock, { kind: 'deck' }>;
  state: AskState;
  disabled: boolean;
  onChange: (next: AskState) => void;
}) {
  const localize = useLocalize();
  const set = (name: string, answer: boolean | null) => {
    const next = { ...state.deck };
    if (answer == null) {
      delete next[name];
    } else {
      next[name] = answer;
    }
    onChange({ ...state, deck: next });
  };
  const options: { answer: boolean | null; label: string }[] = [
    { answer: true, label: deck.yes || localize('com_ui_agent_ask_yes') },
    { answer: false, label: deck.no || localize('com_ui_agent_ask_no') },
    { answer: null, label: localize('com_ui_agent_ask_pass') },
  ];
  return (
    <ul className="m-0 flex list-none flex-col gap-3 p-0" data-testid="ask-deck">
      {deck.cards.map((card) => {
        const current = card.name in state.deck ? state.deck[card.name] : null;
        return (
          <li key={card.name} className="border-border-light rounded-lg border p-3">
            <p className="text-text-primary m-0 mb-2 text-sm [overflow-wrap:anywhere]">
              {card.text}
            </p>
            <div role="group" aria-label={card.text} className="flex flex-wrap gap-2">
              {options.map((option) => (
                <Button
                  key={String(option.answer)}
                  type="button"
                  variant={current === option.answer ? 'submit' : 'outline'}
                  aria-pressed={current === option.answer}
                  disabled={disabled}
                  onClick={() => set(card.name, option.answer)}
                  className="min-h-11 flex-1 px-3.5 font-semibold"
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** The parsed form, drawn: words, then each control in the order the agent wrote them. */
export function AskFormView({
  form,
  state,
  problems,
  disabled,
  onChange,
}: {
  form: ParsedAskForm;
  state: AskState;
  problems: Record<string, AskProblem>;
  disabled: boolean;
  onChange: (next: AskState) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      {form.blocks.map((block, index) => {
        const key = `${index}:${block.kind}`;
        switch (block.kind) {
          case 'text':
            return block.pre ? (
              <pre
                key={key}
                className="bg-surface-secondary text-text-primary m-0 max-w-full overflow-x-auto rounded-lg p-3 text-xs whitespace-pre"
              >
                {block.text}
              </pre>
            ) : (
              <p
                key={key}
                className="text-text-primary m-0 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
              >
                {block.text}
              </p>
            );
          case 'choice':
            return (
              <ChoiceControl
                key={key}
                choice={block}
                state={state}
                problem={problems[block.name] ?? null}
                disabled={disabled}
                onChange={onChange}
              />
            );
          case 'field':
            return (
              <FieldControl
                key={key}
                field={block}
                value={state.single[block.name] ?? ''}
                problem={problems[block.name] ?? null}
                disabled={disabled}
                onChange={(value) =>
                  onChange({ ...state, single: { ...state.single, [block.name]: value } })
                }
              />
            );
          default:
            return (
              <DeckControl
                key={key}
                deck={block}
                state={state}
                disabled={disabled}
                onChange={onChange}
              />
            );
        }
      })}
    </div>
  );
}

function AskGateReady({
  run,
  gateId,
  html,
}: {
  run: Pick<TenantRun, 'identifier'>;
  gateId: string;
  html: string;
}) {
  const localize = useLocalize();
  const form = useMemo(() => parseAskForm(html), [html]);
  const [state, setState] = useState<AskState>(() => initialAskState(form));
  const [tried, setTried] = useState(false);
  const { give, pending, busy, errorKey } = useAnswering(run.identifier, gateId);
  const problems = useMemo(() => askProblems(form, state), [form, state]);
  const answerable = hasControls(form);

  const send = () => {
    setTried(true);
    if (Object.keys(problems).length > 0) {
      return;
    }
    give({ data: buildAskData(form, state) });
  };

  return (
    <form
      className="mt-3 flex flex-col gap-4"
      data-testid="ask-gate"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <AskFormView
        form={form}
        state={state}
        problems={tried ? problems : {}}
        disabled={busy}
        onChange={setState}
      />
      <div className="flex flex-wrap gap-2">
        <CardButton type="submit" intent="primary" loading={pending} disabled={busy && !pending}>
          {localize(answerable ? 'com_ui_agent_ask_send' : 'com_ui_agent_ask_ok')}
        </CardButton>
        {answerable && (
          <CardButton disabled={busy} onClick={() => give({ cancel: true })}>
            {localize('com_ui_agent_ask_skip')}
          </CardButton>
        )}
      </div>
      {errorKey != null && <Status tone="error">{localize(errorKey)}</Status>}
    </form>
  );
}

export function AskGate({ run, gateId }: { run: Pick<TenantRun, 'identifier'>; gateId: string }) {
  const localize = useLocalize();
  const loaded = useGateForm(run.identifier, gateId, 'ask');
  if (loaded.status === 'loading') {
    return <Loading text={localize('com_ui_agent_ask_loading')} />;
  }
  if (loaded.status === 'error') {
    return (
      <Status tone="error">
        {localize(
          loaded.key === 'com_ui_tenant_task_error_gone' ? loaded.key : 'com_ui_agent_ask_error',
        )}
      </Status>
    );
  }
  return <AskGateReady run={run} gateId={gateId} html={loaded.form.html ?? ''} />;
}
