/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The agent panel (LOR-713 to LOR-715, LOR-716): what opens in the right panel slot (`components/RightPanel`: a column
 * beside the chat, a drawer, a bottom sheet on a phone) when a chip over the composer, a launch card's "Open", a push or
 * `?task=<run>` asks for one agent's transcript. This is only the shell: it picks the run among THIS conversation's agents
 * and gives the transcript (`RunTranscript`) the height it fills; the question or gate a run waits on is answered inside the
 * transcript (`TaskQuestion`), and a question that belongs to no run (`?ask=`) is the ask stack above it.
 *
 * Two things an assignment's transcript asks of the page around it: a retry started a new assignment, which the panel opens (the list
 * is refetching, so the panel waits for it rather than saying the agent is not here), and "Continua da qui" writes a research's report
 * into the composer (nothing is sent) and, on a phone, where the sheet covers the composer, closes the sheet.
 *
 * A run of another conversation is never shown: the run is looked up in this conversation's own list, and one that is not
 * there reads as not in this conversation. An agent that ended counts as read once the person has opened it and its
 * transcript is on screen (LOR-675), on every device, not before.
 *
 * Mounted by the slot only while the panel is open, so its reads stop with it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import AskStack from '~/components/Chat/Asks/AskStack';
import { Loading } from '~/components/Loading';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import type { RightPanelIntent } from '~/components/RightPanel/rightPanelModel';
import { mainTextareaId } from '~/common';
import { useOptionalChatFormContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import { useConversationRuns } from '~/hooks/useTenantRuns';
import { NO_CONVERSATION, hasAgentsScope } from '~/hooks/useTenantRunPanel';
import store from '~/store';
import { isOver } from './agentModel';
import RunTranscript from './RunTranscript';

export default function AgentPanel({
  intent,
  onIntentUsed,
}: {
  intent?: RightPanelIntent | null;
  onIntentUsed?: () => void;
}) {
  const localize = useLocalize();
  const conversationId = useRecoilValue(store.conversationIdByIndex(0));
  // A new chat has no agents of its own, but a run started from outside the chat reports into none and its push opens
  // `/c/new?task=<run>` (LOR-671): there the panel reads those runs, and only those.
  const scope = hasAgentsScope(conversationId) ? conversationId : NO_CONVERSATION;
  const [selected, setSelected] = useRecoilState(store.agentPanelRun);
  const setPanel = useSetRecoilState(store.rightPanel);
  const rightPanel = useOptionalRightPanel();
  const form = useOptionalChatFormContext();
  const [askFocus, setAskFocus] = useState<string | null>(null);
  /** The assignment a retry just started: until the list has it, the panel waits for the list instead of saying it is not here. */
  const [started, setStarted] = useState<string | null>(null);
  // The run on screen stays among the listed ones even once opening it marked it read (`held`).
  const { runs, isLoading, isError, isFetching, refetch, markRunSeen } = useConversationRuns(
    scope,
    selected,
  );

  const openStarted = useCallback(
    (identifier: string) => {
      setStarted(identifier);
      setSelected(identifier);
    },
    [setSelected],
  );

  const continueFrom = useCallback(
    (text: string) => {
      const held = form?.getValues('text') ?? '';
      const next = held.trim() === '' ? text : `${held}\n\n${text}`;
      form?.setValue('text', next, { shouldDirty: true, shouldTouch: true });
      if (rightPanel?.mode === 'sheet') {
        setPanel(null);
      }
      requestAnimationFrame(() => {
        const textarea = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
        textarea?.focus();
        textarea?.setSelectionRange(next.length, next.length);
      });
    },
    [form, rightPanel?.mode, setPanel],
  );

  // What a push, a link, a card or a chip asked for: a run to open on, and a question to point at.
  useEffect(() => {
    if (intent == null) {
      return;
    }
    if (intent.task != null) {
      setSelected(intent.task);
    }
    setAskFocus(intent.ask ?? null);
    onIntentUsed?.();
  }, [intent, onIntentUsed, setSelected]);

  // Closing the panel forgets the run: the chips stop marking it, and the next opening starts from what it is asked.
  useEffect(() => () => setSelected(null), [setSelected]);

  const shown = useMemo(() => {
    const key = selected?.toLowerCase();
    return key == null ? null : (runs.find((run) => run.identifier.toLowerCase() === key) ?? null);
  }, [selected, runs]);

  // An agent that ended counts as read once the person has opened it and its transcript is on screen, and not before:
  // listing it is not reading it, and nor is the panel opening on it.
  const shownOver = shown != null && isOver(shown);
  const shownId = shown?.identifier ?? null;
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (shownOver && shownId != null && marked.current !== shownId) {
      marked.current = shownId;
      void markRunSeen(shownId).catch(() => undefined);
    }
  }, [shownOver, shownId, markRunSeen]);

  let body: React.ReactNode;
  if (shown != null) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-panel-transcript">
        <RunTranscript
          key={shown.identifier}
          runId={shown.identifier}
          run={shown}
          onRetried={openStarted}
          onContinue={continueFrom}
        />
      </div>
    );
  } else if (selected != null && (isLoading || (started === selected && isFetching))) {
    body = <Loading label={localize('com_ui_agents_panel_loading')} />;
  } else if (selected != null && isError) {
    body = (
      <div className="flex flex-col items-start gap-2 px-4 py-6" role="alert">
        <p className="text-text-secondary m-0 text-sm">
          {localize('com_ui_tenant_task_error_unreachable')}
        </p>
        <button
          type="button"
          onClick={refetch}
          className="border-border-medium text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary min-h-9 rounded-md border px-3 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none"
        >
          {localize('com_ui_tenant_task_retry')}
        </button>
      </div>
    );
  } else {
    body = (
      <p data-testid="agent-panel-empty" className="text-text-secondary m-0 px-4 py-6 text-sm">
        {localize(selected != null ? 'com_ui_agents_panel_missing' : 'com_ui_agents_panel_pick')}
      </p>
    );
  }

  return (
    <>
      <AskStack scope="unscoped" focusId={askFocus} className="shrink-0 px-3 pt-2.5" />
      {body}
    </>
  );
}
