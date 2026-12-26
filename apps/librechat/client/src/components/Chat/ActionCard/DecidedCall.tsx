/**
 * TENANT-ONLY. The one line a call the person decided keeps in the thread, live and after a reload, read from the stored
 * decision (the approval ledger) and the call itself: what was done after a yes, "you said no" and what was asked after a no. It
 * opens to who decided and when, and to the call as it ran. Nothing here decides anything.
 */
import { memo, useId, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { editedFields } from 'librechat-data-provider';
import type { StoredDecision } from 'librechat-data-provider';
import { parseToolName } from '@librechat/chat';
import { useToolContentPending, useToolContentRequest } from '@librechat/chat/react';
import { CardFolded, CardFrame } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import { callText } from '~/components/Chat/approval/callText';
import { decisionOf, useStoredDecisions } from './decisions';
import { toolStepLabel } from '~/utils/toolSteps';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { useMessageContext } from '~/Providers/MessageContext';
import { formatDay, formatTime } from '~/utils';

const DECIDED_KEY: Record<StoredDecision['decision'], TranslationKeys> = {
  approve: 'com_ui_decided_approved',
  edit: 'com_ui_decided_edited',
  reject: 'com_ui_decided_declined',
  respond: 'com_ui_decided_answered',
};

function parseArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'string') {
    return (args as Record<string, unknown> | undefined) ?? {};
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed != null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The arguments that ran: the voice's, with the fields the person changed. */
function ranWith(
  args: unknown,
  decision: StoredDecision['decision'],
  output: unknown,
): Record<string, unknown> {
  const written = parseArgs(args);
  if (decision !== 'edit') {
    return written;
  }
  const changed = editedFields(output) ?? {};
  return Object.fromEntries(
    Object.entries({ ...written, ...changed }).filter(([, value]) => value !== null),
  );
}

/**
 * What the open line shows of the call. A reloaded thread holds a long call as a preview: opening the line asks for the stored
 * part, and nothing cut is drawn while it is on its way (the part says it is loading).
 */
function HeldCall({ text }: { text: string }): ReactNode {
  useToolContentRequest(true);
  if (useToolContentPending()) {
    return null;
  }
  return (
    <pre
      className="bg-surface-secondary text-text-secondary mt-2 max-h-52 overflow-auto rounded-md p-2 font-mono text-xs break-words whitespace-pre-wrap"
      data-testid="decided-call-ran"
      tabIndex={0}
    >
      {text}
    </pre>
  );
}

function DecidedRecord({
  row,
  name,
  args,
  output,
  toolCallId,
}: {
  row: StoredDecision;
  name: string;
  args: unknown;
  output: unknown;
  toolCallId: string;
}): ReactNode {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const titleId = useId();
  const text = useMemo(
    () => callText(name, ranWith(args, row.decision, output)),
    [name, args, row.decision, output],
  );
  const parsed = parseToolName(name);
  const tool = toolStepLabel(
    parsed.toolName,
    (key) => localize(key as TranslationKeys),
    i18n.language,
    parsed.mcpServer,
  );
  const declined = row.decision === 'reject';
  let state: CardState = declined ? 'declined' : 'done';
  /** An approved call that did not surely run never wears the done tick, and never says it was done. */
  let problem: string | undefined;
  if (row.withheld === 'refused') {
    problem = localize('com_ui_decided_not_sent');
  } else if (row.outcome === 'failed') {
    problem = localize('com_ui_decided_failed');
  } else if (row.outcome === 'unknown') {
    problem = localize('com_ui_decided_unknown');
  }
  if (problem != null) {
    state = 'failed';
  }
  let title = row.asked?.done ?? tool;
  let outcome: string | undefined;
  if (declined) {
    title = localize('com_ui_yes_card_said_no');
    outcome = row.asked?.ask ?? tool;
  } else if (problem != null) {
    title = row.asked?.ask ?? tool;
  }
  const decidedAt = new Date(row.decidedAt);
  const time = formatTime(decidedAt, i18n.language);
  const when = `${formatDay(decidedAt, i18n.language)}, ${time}`;

  return (
    <CardFrame state={state} labelledBy={titleId} testId="decided-call" askId={toolCallId}>
      <span id={titleId} className="sr-only">
        {title}
      </span>
      <CardFolded
        title={title}
        state={state}
        outcome={outcome}
        stamp={problem != null ? `${problem} · ${time}` : time}
      >
        <p className="text-text-primary text-sm [overflow-wrap:anywhere]">
          {declined ? outcome : title}
        </p>
        <p className="text-text-secondary mt-1 text-xs" data-testid="decided-call-by">
          {localize('com_ui_decided_by_you', {
            0: localize(DECIDED_KEY[row.decision]),
            1: when,
          })}
        </p>
        {row.reason != null && (
          <p className="text-text-primary mt-1 text-sm [overflow-wrap:anywhere]">{row.reason}</p>
        )}
        <HeldCall text={text} />
      </CardFolded>
    </CardFrame>
  );
}

/** Nothing for a call nobody decided. */
function DecidedCall({
  toolCallId,
  name,
  args,
  output,
}: {
  toolCallId: string;
  name: string;
  args: unknown;
  output: unknown;
}): ReactNode {
  const { messageId } = useMessageContext();
  const row = decisionOf(useStoredDecisions(), messageId, toolCallId);
  /** An id a provider used twice is told apart by the tool. */
  if (row == null || row.name !== name) {
    return null;
  }
  return (
    <DecidedRecord row={row} name={name} args={args} output={output} toolCallId={toolCallId} />
  );
}

export default memo(DecidedCall);
