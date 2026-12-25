/**
 * TENANT-ONLY. The line a call the person decided on a card keeps in the thread, live and after a reload, read from the stored
 * decision (the approval ledger) and the call itself. It opens to what the card held: the message as sent or the arguments, what
 * was pressed, by whom and when. Nothing here decides anything.
 */
import { memo, useId, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { editedFields } from 'librechat-data-provider';
import type { StoredDecision } from 'librechat-data-provider';
import { buildApprovalPreview, parseToolName } from '@librechat/chat';
import { useToolContentPending, useToolContentRequest } from '@librechat/chat/react';
import { CardFolded, CardFrame } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import {
  ArgumentsPreview,
  parseMessagePreview,
  readsAsMessage,
} from '~/components/Chat/approval/ArgumentsPreview';
import { decisionOf, useStoredDecisions } from './decisions';
import { toolStepLabel } from '~/utils/toolSteps';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { useMessageContext } from '~/Providers/MessageContext';
import { formatDay, formatTime } from '~/utils';

const MAX_NAMED = 2;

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

function recipients(
  request: { name: string; arguments: Record<string, unknown> },
  kind: Parameters<typeof parseMessagePreview>[0],
): string {
  const model = parseMessagePreview(kind, request.arguments, request.name);
  if (model == null) {
    return '';
  }
  if (model.kind !== 'email') {
    return model.chatId;
  }
  const all = [...model.to, ...model.cc, ...model.bcc].map((mailbox) => mailbox.address);
  const rest = all.length - MAX_NAMED;
  return `${all.slice(0, MAX_NAMED).join(', ')}${rest > 0 ? `, +${rest}` : ''}`;
}

/**
 * What the open line shows of the call. A reloaded thread holds a long call as a preview: opening the line asks for the stored
 * part, and nothing cut is drawn while it is on its way (the part says it is loading).
 */
function HeldCall({
  request,
  preview,
  toolCallId,
}: {
  request: Parameters<typeof ArgumentsPreview>[0]['request'];
  preview: Parameters<typeof ArgumentsPreview>[0]['preview'];
  toolCallId: string;
}): ReactNode {
  useToolContentRequest(true);
  if (useToolContentPending()) {
    return null;
  }
  return (
    <div className="mt-2">
      <ArgumentsPreview request={request} preview={preview} actionId={`decided:${toolCallId}`} />
    </div>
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
  const request = useMemo(
    () => ({
      name,
      tool_call_id: toolCallId,
      arguments: ranWith(args, row.decision, output),
    }),
    [name, toolCallId, args, row.decision, output],
  );
  const preview = useMemo(() => buildApprovalPreview(request), [request]);
  const parsed = parseToolName(name);
  const title = toolStepLabel(
    parsed.toolName,
    (key) => localize(key as TranslationKeys),
    i18n.language,
    parsed.mcpServer,
  );
  const outcome = readsAsMessage(request, preview)
    ? recipients(request, preview.kind as Parameters<typeof parseMessagePreview>[0])
    : '';

  let state: CardState = row.decision === 'reject' ? 'declined' : 'done';
  let chip = localize(DECIDED_KEY[row.decision]);
  /** An approved call that did not surely run never wears the done tick. */
  if (row.withheld === 'refused') {
    state = 'failed';
    chip = localize('com_ui_decided_not_sent');
  } else if (row.outcome === 'failed') {
    state = 'failed';
    chip = localize('com_ui_decided_failed');
  } else if (row.outcome === 'unknown') {
    state = 'failed';
    chip = localize('com_ui_decided_unknown');
  }
  const decidedAt = new Date(row.decidedAt);
  const when = `${formatDay(decidedAt, i18n.language)}, ${formatTime(decidedAt, i18n.language)}`;

  return (
    <CardFrame state={state} labelledBy={titleId} testId="decided-call" askId={toolCallId}>
      <span id={titleId} className="sr-only">
        {title}
      </span>
      <CardFolded
        title={title}
        state={state}
        outcome={outcome}
        stamp={`${chip} · ${formatTime(decidedAt, i18n.language)}`}
      >
        <p className="text-text-secondary text-xs" data-testid="decided-call-by">
          {localize('com_ui_decided_by_you', { 0: chip, 1: when })}
        </p>
        {row.reason != null && (
          <p className="text-text-primary mt-1 text-sm [overflow-wrap:anywhere]">{row.reason}</p>
        )}
        <HeldCall request={request} preview={preview} toolCallId={toolCallId} />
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
