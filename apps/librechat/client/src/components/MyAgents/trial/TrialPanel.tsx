/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md, "Trying an agent".
 *
 * "Try it", beside the sheet of an agent of one's own: a small chat on the draft of what the sheet says now. Sending puts
 * the sheet in the draft first (never the saved agent), then asks as any chat does; the head decides it is a trial and lets
 * it write nothing (`ownAgentTrial.js`). The tab keeps which trial it is, so leaving the page and coming back finds it.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useQueryClient } from '@tanstack/react-query';
import { buildTree, EModelEndpoint, Constants } from 'librechat-data-provider';
import { Button } from '@librechat/client';
import { ComposerField, ComposerFrame, SendButton, StopButton } from '@librechat/chat/components';
import {
  useIsSubmitting,
  submissionByIndex,
  isSubmittingFamily,
  ChatSessionProvider,
} from '@librechat/chat/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AgentFields, AgentRefusal } from '~/data-provider';
import type { KeptTrial } from '../sheetStorage';
import { OwnerTextProvider } from '~/components/Chat/Messages/PrivateText';
import { keepTrial, keptTrial, sameFields, trialKey } from '../sheetStorage';
import { prepareOwnTrial, discardOwnTrial } from '~/data-provider';
import { renderMessages } from '~/components/Chat/Messages/load';
import AppChatSurface from '~/components/Chat/Surface';
import { ownAgentId, ownVoiceId } from '~/utils/ownAgents';
import { useChatContext, useFileMapContext } from '~/Providers';
import TrialHosts, { TRIAL_PANE } from './TrialHosts';
import { refusalOf } from '../sheetWords';
import { useLocalize } from '~/hooks';
import { clearMessagesCache, cn } from '~/utils';
import store from '~/store';

export type TrialProps = {
  /** The sheet's key in this tab's storage. */
  storageKey: string;
  /** The sheet as it is now. */
  fields: AgentFields;
  /** The saved agent being changed; none for a new one. */
  agentId?: string;
  /** Who answers, as the sheet shows them. */
  face: ReactNode;
  /** A connector as the person knows it. */
  serviceName: (server: string) => string;
  /** Whether the panel names itself: not as a tab, whose name it has. */
  titled: boolean;
  /** A message is on its way to the draft: saving now would replace the draft under it. */
  onBusy?: (busy: boolean) => void;
};

/** No rail of the thread's turns: the column is narrow and the thread short. */
const NO_RAIL = { renderNav: () => null };

/** The conversation the trial's pane is on; with no draft yet there is no one to send to. */
const conversationOf = (draft?: string, conversationId?: string): TConversation => ({
  conversationId: conversationId ?? Constants.NEW_CONVO,
  endpoint: EModelEndpoint.agents,
  ...(draft && { agent_id: ownAgentId(draft), spec: ownVoiceId(draft) }),
  title: null,
  createdAt: '',
  updatedAt: '',
});

function TrialChat({
  messages,
  trial,
  onRestart,
  onPrepared,
  storageKey,
  fields,
  agentId,
  serviceName,
  titled,
  onBusy,
}: TrialProps & {
  messages: TMessage[] | null;
  trial: KeptTrial | null;
  onRestart: () => void;
  onPrepared: (draft: string, sameChat: boolean) => void;
}) {
  const localize = useLocalize();
  const titleId = useId();
  const fileMap = useFileMapContext();
  const enterToSend = useRecoilValue(store.enterToSend);
  const { ask, conversation, isSubmitting, handleStopGenerating } = useChatContext();
  const field = useRef<HTMLTextAreaElement | null>(null);
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dropped, setDropped] = useState<string[]>([]);

  const tree = buildTree({ messages, fileMap }) ?? [];
  const answered = messages?.some((message) => message.isCreatedByUser !== true) === true;
  const newer = answered && trial != null && !sameFields(trial.said, fields);
  const busy = preparing || pending != null;

  useEffect(() => {
    if (!busy) {
      return;
    }
    onBusy?.(true);
    return () => onBusy?.(false);
  }, [busy, onBusy]);

  /* The button goes with the trial: the composer takes the focus it had. */
  const restart = () => {
    onRestart();
    field.current?.focus();
  };

  const refused = (failure: { response?: { data?: AgentRefusal } }) => {
    const said = refusalOf(failure.response?.data ?? {});
    setError(
      said.text === 'com_own_agents_err_save'
        ? localize('com_own_agents_trial_failed')
        : localize(said.text, { max: said.max ?? 0 }),
    );
  };

  const prepare = (words: string) => {
    setPreparing(true);
    setError(null);
    prepareOwnTrial(fields, { draft: trial?.draft, edit: agentId })
      .then((made) => {
        /* Another draft, or a chat the draft no longer names: what was said belongs to a trial that is over. */
        const chat = trial?.conversationId;
        const sameChat = made.draft === trial?.draft && (chat == null || made.trial === chat);
        onPrepared(made.draft, sameChat);
        setDropped(made.dropped);
        setPending(words);
      })
      .catch(refused)
      .finally(() => setPreparing(false));
  };

  /* Sent once the pane is on the draft the head just made or kept: `ask` reads the conversation of this render. */
  useEffect(() => {
    if (pending == null || isSubmitting || trial == null) {
      return;
    }
    if (conversation?.agent_id !== ownAgentId(trial.draft)) {
      return;
    }
    setPending(null);
    if (ask({ text: pending }, { overrideManualSkills: [], overrideQuotes: [] }) === false) {
      setError(localize('com_own_agents_trial_failed'));
      return;
    }
    setText('');
    keepTrial(storageKey, { ...trial, said: fields });
  }, [pending, isSubmitting, conversation, trial, ask, fields, storageKey, localize]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const words = text.trim();
    if (words && !busy && !isSubmitting) {
      prepare(words);
    }
  };

  return (
    <section
      aria-labelledby={titleId}
      data-testid="agent-trial"
      className="bg-surface-secondary flex h-full min-h-0 w-full flex-col"
    >
      {titled || trial != null ? (
        <div
          className={cn(
            'border-border-medium flex shrink-0 items-center justify-end gap-2 border-b px-4',
            titled && 'min-h-16',
          )}
        >
          <h3
            id={titleId}
            className={cn('min-w-0 flex-1 text-sm font-semibold', !titled && 'sr-only')}
          >
            {localize('com_own_agents_trial')}
          </h3>
          {trial != null ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={busy}
              onClick={restart}
            >
              {localize('com_own_agents_trial_restart')}
            </Button>
          ) : null}
        </div>
      ) : (
        <h3 id={titleId} className="sr-only">
          {localize('com_own_agents_trial')}
        </h3>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {tree.length > 0 ? (
          renderMessages({ messagesTree: tree, messages, slots: NO_RAIL })
        ) : (
          <p className="text-text-secondary m-auto max-w-[18rem] px-4 text-center text-sm">
            {localize('com_own_agents_trial_empty')}
          </p>
        )}
      </div>

      {newer ? (
        <p role="status" className="text-text-secondary px-5 pb-2 text-xs">
          {localize('com_own_agents_trial_newer')}
        </p>
      ) : null}
      {dropped.length > 0 ? (
        <p role="status" className="text-status-warning px-5 pb-2 text-xs">
          {localize('com_own_agents_trial_dropped', {
            services: dropped.map(serviceName).join(', '),
          })}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-text-destructive px-5 pb-2 text-sm">
          {error}
        </p>
      ) : null}

      <ComposerFrame
        onSubmit={submit}
        direction="auto"
        maximizeChatSpace
        clearanceClassName="pb-3"
        focused={focused}
        isTemporary={false}
        onFocusDraft={() => field.current?.focus()}
      >
        <ComposerField
          textAreaRef={field}
          value={text}
          listening={false}
          dictationActive={false}
          locked={false}
          ariaLabel={localize('com_own_agents_trial_placeholder')}
          textareaProps={{
            value: text,
            placeholder: localize('com_own_agents_trial_placeholder'),
            'data-testid': 'agent-trial-input',
            onChange: (event) => setText(event.target.value),
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
            onKeyDown: (event) => {
              const newline = event.shiftKey || !enterToSend;
              if (event.key === 'Enter' && !newline && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            },
          }}
        />
        <div className="flex items-center justify-end px-2 pb-2">
          {isSubmitting ? (
            <StopButton stop={handleStopGenerating} setShowStopButton={() => undefined} />
          ) : (
            <SendButton disabled={busy} text={text} />
          )}
        </div>
      </ComposerFrame>
    </section>
  );
}

export default function TrialPanel(props: TrialProps) {
  const { storageKey, face } = props;
  const client = useQueryClient();
  const jotai = useStore();
  const [trial, setTrial] = useState<KeptTrial | null>(() => keptTrial(storageKey));
  const [conversation, setConversation] = useState<TConversation | null>(() => {
    clearMessagesCache(client, Constants.NEW_CONVO);
    return conversationOf(trial?.draft, trial?.conversationId);
  });
  const isSubmitting = useIsSubmitting(TRIAL_PANE);
  const conversationId = conversation?.conversationId ?? Constants.NEW_CONVO;

  /* The messages are read under the id the pane started the turn with until the turn ends, as the chat's own route does. */
  const [route, setRoute] = useState(conversationId);
  if (!isSubmitting && route !== conversationId) {
    setRoute(conversationId);
  }

  /* The head names the chat on the first turn. */
  const named = conversationId === Constants.NEW_CONVO ? undefined : conversationId;
  useEffect(() => {
    if (named == null) {
      return;
    }
    setTrial((current) => {
      if (current == null || current.conversationId === named) {
        return current;
      }
      const next = { ...current, conversationId: named };
      keepTrial(storageKey, next);
      return next;
    });
  }, [named, storageKey]);

  /* The pane's stream is this panel's: left, it is dropped here and picked up again from the head on the way back. */
  useEffect(
    () => () => {
      jotai.set(submissionByIndex(TRIAL_PANE), null);
      jotai.set(isSubmittingFamily(TRIAL_PANE), false);
    },
    [jotai],
  );

  const freshChat = (draft?: string) => {
    jotai.set(submissionByIndex(TRIAL_PANE), null);
    jotai.set(isSubmittingFamily(TRIAL_PANE), false);
    clearMessagesCache(client, Constants.NEW_CONVO);
    setConversation(conversationOf(draft));
    setRoute(Constants.NEW_CONVO);
  };

  const onPrepared = (draft: string, sameChat: boolean) => {
    const chat = sameChat ? trial?.conversationId : undefined;
    const next = { draft, said: props.fields, ...(chat && { conversationId: chat }) };
    keepTrial(storageKey, next);
    setTrial(next);
    if (!sameChat) {
      freshChat(draft);
    } else if (conversation?.agent_id == null) {
      setConversation(conversationOf(draft, chat));
    }
  };

  const onRestart = () => {
    const draft = trial?.draft;
    sessionStorage.removeItem(trialKey(storageKey));
    setTrial(null);
    freshChat();
    if (draft) {
      /* What is left is the head's to expire. */
      discardOwnTrial(draft).catch(() => undefined);
    }
  };

  return (
    <TrialHosts pane={{ conversation, setConversation }} face={face}>
      {/* What the message list reads of its surroundings, as a chat's pane gives it. */}
      <AppChatSurface>
        <ChatSessionProvider index={TRIAL_PANE} conversationId={route}>
          {({ messages }) => (
            <OwnerTextProvider
              messages={messages}
              conversationId={route}
              isSubmitting={isSubmitting}
            >
              <TrialChat
                {...props}
                messages={messages}
                trial={trial}
                onRestart={onRestart}
                onPrepared={onPrepared}
              />
            </OwnerTextProvider>
          )}
        </ChatSessionProvider>
      </AppChatSurface>
    </TrialHosts>
  );
}
