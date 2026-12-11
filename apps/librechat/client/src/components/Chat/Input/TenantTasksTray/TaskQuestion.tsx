/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The band a task that waits on him draws (LOR-597, docs/design/brief-tasks-tray.md): the
 * question, and buttons that name the answer. Which buttons depends on what the run is blocked on:
 *
 *   question   a worker's `worker-ask`: its options by index, or a free-text reply when it has none
 *   gate       an Orca gate: its options, only when the head may resolve it (`headResolvable`)
 *   handoff    a login wall: "Open the screen" (opens the browser panel on that profile in control mode) plus its options
 *   password   a password request: typed in its own card (`Chat/Asks`), so nothing here but the question
 *   plan       the agent's plan, waiting for the person (LOR-1117): read in full, approved or refined with words (`Chat/Agents/GateForms`)
 *   ask        the agent's own question (LOR-1117): its form drawn in the panel, answered with the form's values (`Chat/Agents/GateForms`)
 *
 * Drawn on the action card's frame (LOR-997): the question is its title, the chip says waiting, working (the V in the pressed button, the others
 * off) or failed, and the buttons are the card's: a recognised yes is the green one, a recognised no the red outline.
 *
 * What is sent is an option's INDEX, never its text, so the browser cannot answer a question
 * with a string the run did not offer. A gate takes no free text at all. A handoff's screen is shown inside the app over the
 * signed-in session (`?browser=<profile>&control=1`, LOR-674): there is no address to fetch or keep.
 */
import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CardActions,
  CardButton,
  CardChip,
  CardFailure,
  CardFrame,
  CardHeader,
} from '@librechat/chat/components';
import type { CardButtonRole, CardState } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { CARD_STATE_KEY } from '~/components/Chat/ActionCard/model';
import { TenantRunActionError, useTenantRunActions } from '~/hooks/useTenantRuns';
import type { TenantRun } from '~/hooks/useTenantRuns';
import { AskGate, PlanGate } from '~/components/Chat/Agents/GateForms';
import { optionTone } from './taskModel';
import type { OptionTone } from './taskModel';

/** How long the buttons stay off after an answer landed: the run list refetches within the 3s live poll. */
const SETTLE_MS = 4000;

/** What a refused answer says, by the reason the server gave. Anything not listed is the generic line. */
const ERROR_KEY: Partial<Record<TenantRunActionError['code'], TranslationKeys>> = {
  stale: 'com_ui_tenant_task_error_gone',
  answered: 'com_ui_tenant_task_error_gone',
  expired: 'com_ui_tenant_task_error_gone',
  gone: 'com_ui_tenant_task_error_gone',
  'not-found': 'com_ui_tenant_task_error_gone',
  'no-question': 'com_ui_tenant_task_error_gone',
  'no-gate': 'com_ui_tenant_task_error_gone',
  disabled: 'com_ui_tenant_task_error_not_here',
  'not-resolvable': 'com_ui_tenant_task_error_not_here',
  unreachable: 'com_ui_tenant_task_error_unreachable',
};

function errorKeyOf(error: unknown): TranslationKeys {
  return (
    (error instanceof TenantRunActionError ? ERROR_KEY[error.code] : undefined) ??
    'com_ui_tenant_task_error_generic'
  );
}

const OPTION_INTENT: Record<OptionTone, CardButtonRole> = {
  yes: 'approve',
  no: 'decline',
  choice: 'secondary',
};

/** The next question of a run starts clean: no reply typed for the last one, no old error, no settling. */
export default function TaskQuestion({ run }: { run: TenantRun }) {
  const wait = run.waitingOn;
  return <TaskQuestionBody key={wait?.questionId ?? wait?.gate?.id ?? wait?.question} run={run} />;
}

function TaskQuestionBody({ run }: { run: TenantRun }) {
  const localize = useLocalize();
  const { answer, resolveGate, gateScreenProfile } = useTenantRunActions();
  const navigate = useNavigate();
  /** A worker's handoff opens inside the app (LOR-674): the browser panel on that profile, in control mode. */
  const openScreen = async (identifier: string, gateId: string) => {
    const profile = await gateScreenProfile(identifier, gateId);
    navigate({ search: `?browser=${encodeURIComponent(profile)}&control=1` });
  };
  const leadId = useId();
  const replyId = useId();
  const [pending, setPending] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<TranslationKeys | null>(null);
  const [reply, setReply] = useState('');
  /** An answer landed: the run's list is refetched by the hook, but until that arrives this very
   * question is still drawn with live buttons, and a second tap would send a second answer. */
  const [settling, setSettling] = useState(false);
  useEffect(() => {
    if (!settling) {
      return undefined;
    }
    const timer = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling]);

  const wait = run.waitingOn;
  if (wait == null) {
    return null;
  }
  const gate = wait.gate;
  // A dispatch older than LOR-598 only ever recorded worker questions and sent no kind.
  const kind = wait.kind ?? 'question';
  const busy = pending != null || settling;

  /** The tap's own promise. `answers` is false for opening a screen, which leaves the question as it was. */
  const attempt = (key: string, call: () => Promise<void>, answers = true) => {
    setPending(key);
    setErrorKey(null);
    call()
      .then(() => {
        if (answers) {
          setReply('');
          setSettling(true);
        }
      })
      .catch((error: unknown) => setErrorKey(errorKeyOf(error)))
      .finally(() => setPending(null));
  };

  const options = (kind === 'gate' || kind === 'handoff' ? gate?.options : wait.options) ?? [];
  const canChoose =
    kind === 'question'
      ? wait.questionId != null
      : (kind === 'gate' || kind === 'handoff') && gate?.headResolvable === true;
  // Only a handoff has a screen the head opens for him; a password is typed on the form its push
  // carries, which the head never hands out (LOR-598).
  const canOpenLink = kind === 'handoff' && gate != null;
  const freeText = kind === 'question' && wait.questionId != null && options.length === 0;
  // A plan and the agent's own question carry what the person is shown in the gate itself, read when the card opens.
  const formGate =
    (kind === 'plan' || kind === 'ask') && gate != null && gate.headResolvable === true;
  const nothingToDo = !(canChoose && options.length > 0) && !canOpenLink && !freeText && !formGate;

  const choose = (index: number) => {
    if (kind === 'question' && wait.questionId != null) {
      attempt(`option:${index}`, () =>
        answer(run.identifier, { questionId: wait.questionId as string, optionIndex: index }),
      );
    } else if (gate != null) {
      attempt(`option:${index}`, () => resolveGate(run.identifier, gate.id, index));
    }
  };

  const sendReply = () => {
    const text = reply.trim();
    if (text === '' || wait.questionId == null) {
      return;
    }
    attempt('reply', () =>
      answer(run.identifier, { questionId: wait.questionId as string, answer: text }),
    );
  };

  const waiting: CardState = busy ? 'working' : 'waiting';
  const state: CardState = errorKey != null ? 'failed' : waiting;

  return (
    <CardFrame state={state} labelledBy={leadId} testId="tenant-task-question" enter>
      <CardHeader
        titleId={leadId}
        title={wait.question}
        trailing={<CardChip state={state} label={localize(CARD_STATE_KEY[state])} />}
      />

      {(canChoose || canOpenLink) && (
        <CardActions labelledBy={leadId}>
          {canOpenLink && gate != null && (
            <CardButton
              intent="primary"
              disabled={busy && pending !== 'link'}
              loading={pending === 'link'}
              aria-describedby={leadId}
              onClick={() => attempt('link', () => openScreen(run.identifier, gate.id), false)}
            >
              {localize('com_ui_tenant_task_open_screen')}
            </CardButton>
          )}
          {canChoose &&
            options.map((label, index) => (
              <CardButton
                key={`${index}:${label}`}
                intent={OPTION_INTENT[optionTone(label)]}
                disabled={busy && pending !== `option:${index}`}
                loading={pending === `option:${index}`}
                aria-describedby={leadId}
                onClick={() => choose(index)}
              >
                {label}
              </CardButton>
            ))}
        </CardActions>
      )}

      {formGate &&
        gate != null &&
        (kind === 'plan' ? (
          <PlanGate run={run} gateId={gate.id} />
        ) : (
          <AskGate run={run} gateId={gate.id} />
        ))}

      {freeText && (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            sendReply();
          }}
        >
          <label htmlFor={replyId} className="sr-only">
            {localize('com_ui_tenant_task_reply_label')}
          </label>
          <textarea
            id={replyId}
            value={reply}
            rows={2}
            disabled={busy}
            onChange={(event) => setReply(event.target.value)}
            placeholder={localize('com_ui_tenant_task_reply_label')}
            className="border-border-medium bg-surface-primary text-text-primary placeholder:text-text-secondary focus-visible:ring-ring-primary w-full resize-none rounded-lg border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
          />
          <CardButton
            type="submit"
            intent="primary"
            loading={busy}
            disabled={reply.trim() === ''}
            className="self-start"
          >
            {localize('com_ui_tenant_task_reply_send')}
          </CardButton>
        </form>
      )}

      {nothingToDo && (
        <p className="text-text-secondary mt-2 text-xs" data-testid="tenant-task-not-here">
          {localize('com_ui_tenant_task_error_not_here')}
        </p>
      )}
      {busy && (
        <p className="sr-only" role="status">
          {localize('com_ui_submitting')}
        </p>
      )}
      {errorKey != null && (
        <CardFailure testId="tenant-task-error">{localize(errorKey)}</CardFailure>
      )}
    </CardFrame>
  );
}
