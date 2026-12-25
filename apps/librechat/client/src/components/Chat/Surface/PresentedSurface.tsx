/**
 * TENANT-ONLY. A surface a voice put in the chat on purpose (`present`).
 *
 * A surface that waits is a live `ask_user_question` pause: a press answers it with the button's id and what was filled in, and the
 * run resumes; what the button does is read from the surface the tool built from its own arguments, never from what this component
 * posts. One that does not wait has no pause: `answer` and `call_tool` send a chat message, which the model answers with an ordinary
 * call that meets every gate, and `dismiss` hides it. Nothing here can approve or decline anything. Once answered it folds to the
 * card's one line.
 */
import { useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PRESENT_SEND_ID, readSurface } from 'librechat-data-provider';
import {
  CardChip,
  CardFailure,
  CardFolded,
  CardFrame,
  CardMotion,
} from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import type { Press, Presented } from './presented';
import type { SurfacePress } from './SurfaceView';
import type { TranslationKeys } from '~/hooks';
import {
  useAskSubmitStatus,
  useResumeSubmit,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import {
  answeredDocument,
  filledOf,
  presentedFromArgs,
  pressOf,
  retiredCardText,
  shownAs,
} from './presented';
import { sendCaptionKey } from './send';
import { CARD_STATE_KEY } from '~/components/Chat/ActionCard/model';
import { useOptionalMessagesOperations } from '~/Providers';
import { useShareContext } from '~/Providers/ShareContext';
import { useLocalize } from '~/hooks';
import { formatDay, formatTime } from '~/utils';
import SurfaceView from './SurfaceView';

const ACCEPTED = ['answer', 'call_tool', 'dismiss'] as const;
/** The wrapper carries the card's margins, so they stay where they are while its height moves. */
const MOTION_CLASS = 'my-2 [&>*]:my-0';

/** The chat message a press of a surface that does not wait sends. */
function messageFor({ label, action, values }: SurfacePress): string {
  const filled =
    Object.keys(values).length > 0 ? ['', '```json', JSON.stringify(values), '```'] : [];
  if (action.name !== 'call_tool') {
    return [label, ...filled].join('\n');
  }
  return [
    label,
    '',
    `Call the tool \`${String(action.context.tool)}\` with these arguments:`,
    '```json',
    JSON.stringify(action.context.arguments ?? {}, null, 2),
    '```',
    ...filled,
  ].join('\n');
}

export default function PresentedSurfaceCard({
  presented,
  toolCallId,
  actionId,
  output = '',
  settled = false,
  from,
}: {
  presented: Presented;
  /** The subagent that presented it, in the parent's thread. */
  from?: string;
  toolCallId?: string;
  /** The live pause this surface is the question of; absent for one that does not wait or is already answered. */
  actionId?: string;
  /** The tool call's stored output, which names the button once the surface was answered. */
  output?: string;
  /** The turn is over: a surface that waited and has no answer was never answered. */
  settled?: boolean;
}): ReactNode {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const titleId = useId();
  const ask = useOptionalMessagesOperations()?.ask;
  const visitor = useShareContext().isSharedConvo === true;
  const { getAskStatus } = useAskSubmitStatus();
  const { submitAskAnswer } = useResumeSubmit();
  const [sent, setSent] = useState<
    (Press & { at: Date; dismissed: boolean; values: Record<string, unknown> }) | null
  >(null);

  const status = actionId != null ? getAskStatus(actionId) : 'idle';
  const recorded = useMemo(() => pressOf(output, presented.document), [output, presented.document]);
  const answered = recorded ?? (actionId == null || status === 'submitted' ? sent : null);
  const dismissed = answered != null && sent?.dismissed === true;

  if (dismissed && actionId == null && !presented.wait) {
    return null;
  }

  let state: CardState = 'waiting';
  if (answered != null) {
    state = dismissed ? 'declined' : 'done';
  } else if (actionId != null) {
    const byStatus = { submitting: 'working', error: 'failed', expired: 'expired' } as const;
    state = byStatus[status as keyof typeof byStatus] ?? 'waiting';
  } else if (presented.wait && settled) {
    state = 'expired';
  }

  let chipKey: TranslationKeys = CARD_STATE_KEY[state];
  if (state === 'done') {
    chipKey = presented.wait
      ? 'com_ui_action_card_state_answered'
      : 'com_ui_action_card_state_sent';
  } else if (state === 'declined') {
    chipKey = 'com_ui_action_card_state_closed';
  }

  const title = presented.document.title || localize('com_ui_surface_card');
  /** The added send button is named for what it sends, whatever language the run wrote it in. */
  let outcome = answered?.label;
  if (answered?.id === PRESENT_SEND_ID) {
    const read = readSurface(presented.document);
    outcome = read.ok ? localize(sendCaptionKey(read.surface)) : outcome;
  }
  if (state === 'done' || state === 'declined' || state === 'expired') {
    const filled = filledOf(output);
    const at = sent?.at ?? filled.at;
    const when = at && `${formatDay(at, i18n.language)}, ${formatTime(at, i18n.language)}`;
    let pressedLine = localize('com_ui_surface_unanswered');
    if (answered != null) {
      /** A visitor of a shared link did not press: the words say what was pressed, not by whom. */
      const who = visitor ? '_neutral' : '';
      pressedLine = when
        ? localize(`com_ui_surface_pressed_at${who}` as TranslationKeys, {
            0: outcome ?? '',
            1: when,
          })
        : localize(`com_ui_surface_pressed${who}` as TranslationKeys, { 0: outcome ?? '' });
    }
    const stamp = [localize(chipKey), at != null && formatTime(at, i18n.language)]
      .filter(Boolean)
      .join(' · ');
    return (
      /* One wrapper around the open card and its line, so the change between them glides. */
      <CardMotion state={state} className={MOTION_CLASS}>
        <CardFrame state={state} labelledBy={titleId} testId="presented-surface" askId={toolCallId}>
          <span id={titleId} className="sr-only">
            {title}
          </span>
          <CardFolded title={title} state={state} outcome={outcome} stamp={stamp}>
            <SurfaceView
              document={answeredDocument(presented.document, sent?.values ?? filled.values)}
              testId="presented-surface-record"
              tone="plain"
            />
            <p className="text-text-secondary mt-2 text-xs" data-testid="presented-surface-by">
              {pressedLine}
            </p>
          </CardFolded>
        </CardFrame>
      </CardMotion>
    );
  }

  const press = (pressed: SurfacePress) => {
    const record = {
      id: pressed.componentId,
      label: pressed.label,
      at: new Date(),
      dismissed: pressed.action.name === 'dismiss',
      values: pressed.values,
    };
    setSent(record);
    if (actionId != null) {
      submitAskAnswer(actionId, {
        card: pressed.componentId,
        ...(presented.hasForm && { form: JSON.stringify(pressed.values) }),
      });
      return;
    }
    if (!record.dismissed) {
      ask?.({ text: messageFor(pressed) });
    }
  };

  const document =
    !presented.wait && shownAs(output) === 'text'
      ? { ...presented.document, messages: [] }
      : presented.document;

  return (
    <CardMotion state={state} className={MOTION_CLASS}>
      <SurfaceView
        document={document}
        testId="presented-surface"
        origin={from ? localize('com_ui_surface_origin', { 0: from }) : undefined}
        state={state}
        tone={presented.wait ? undefined : 'plain'}
        accepts={ACCEPTED}
        onPress={press}
        busy={state === 'working'}
        pressedKey={sent?.id ?? null}
        chip={presented.wait && <CardChip state={state} label={localize(chipKey)} />}
        footer={
          state === 'failed' && <CardFailure>{localize('com_ui_approval_error')}</CardFailure>
        }
      />
    </CardMotion>
  );
}

/**
 * The stored `present` call of a message, the record a reload reads. The live pause owns the surface while the run waits on it
 * (`Part.tsx`'s claim), so a call still waiting draws nothing here, and one that does not wait is drawn only once the tool said it
 * was shown.
 */
export function PresentedToolCall({
  args,
  output,
  toolCallId,
  isSubmitting,
  failed,
}: {
  args: unknown;
  output: string;
  toolCallId?: string;
  isSubmitting: boolean;
  failed: boolean;
}): ReactNode {
  const presented = useMemo(() => presentedFromArgs(args), [args]);
  if (presented == null || failed) {
    return null;
  }
  if (!presented.wait) {
    return shownAs(output) == null ? null : (
      <PresentedSurfaceCard presented={presented} toolCallId={toolCallId} output={output} />
    );
  }
  if (output === '' && isSubmitting) {
    return null;
  }
  /** A surface refused twice never paused: the tool answered with its text. */
  if (shownAs(output) === 'text') {
    return (
      <SurfaceView document={{ ...presented.document, messages: [] }} testId="presented-surface" />
    );
  }
  return (
    <PresentedSurfaceCard presented={presented} toolCallId={toolCallId} output={output} settled />
  );
}

/** A call saved by the card this tool replaced: its title and its note, as text. */
export function RetiredCard({ args }: { args: unknown }): ReactNode {
  const words = retiredCardText(args);
  return words == null ? null : (
    <SurfaceView
      document={{ title: words.title, fallback: words.body, messages: [] }}
      testId="presented-surface"
    />
  );
}
