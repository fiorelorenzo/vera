import { memo, useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useForm } from 'react-hook-form';
import { useParams } from 'react-router-dom';
import { Constants } from 'librechat-data-provider';
import { ChatScreen, QueuedTurnPortalProvider, getChatPaneView } from '@librechat/chat/components';
import {
  ChatSessionProvider,
  useScrollbarGutterSeed,
  ComposerRestoreProvider,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { TChatProject, TMessage } from 'librechat-data-provider';
import type { ChatFormValues } from '~/common';
import { AddedChatContext, ChatFormProvider, useChatContext, useFileMapContext } from '~/Providers';
import { AssistantsMapContext, useAssistantsMapContext } from '~/Providers/AssistantsMapContext';
import { AgentsMapContext, useAgentsMapContext } from '~/Providers/AgentsMapContext';
import Footer, { useLandingFooter, useConfiguredFooter } from './Footer';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import ApprovalProvider from './Messages/Content/ApprovalContext';
import { DecisionsProvider } from './ActionCard/decisions';
import { preloadMessages, renderMessages } from './Messages/load';
import BrowserStrip from './BrowserPanel/BrowserStrip';
import ChatQuestions from './Asks/ChatQuestions';
import FirstBriefReturn from '~/components/Projects/FirstBriefReturn';
import { sendingProject } from '~/components/Projects/firstSteps';
import ProjectBadge from '~/components/Projects/ProjectBadge';
import { OwnerTextProvider } from './Messages/PrivateText';
import { TargetContext } from '~/Providers/TargetContext';
import useLeftRoute from '~/hooks/Chat/useLeftRoute';
import useTarget from '~/hooks/Chat/target';
import { useAddedResponse } from '~/hooks';
import Presentation from './Presentation';
import WelcomeBackdrop from './Backdrop';
import GoneAgent from '~/components/MyAgents/GoneAgent';
import KeyNeeded from '~/components/Person/KeyNeeded';
import ChatForm from './Input/ChatForm';
import { TraceSurface } from './Trace';
import AskHost from './AskHost';
import Landing from './Landing';
import Header from './Header';
import { cn } from '~/utils';
import store from '~/store';

type ChatViewProps = {
  index?: number;
  project?: TChatProject;
  /** The route is loading another conversation, or failed to. */
  routePending?: boolean;
  historyReady?: boolean;
};

/**
 * The generic disclaimer and the policy links are the welcome screen's, where the deployment
 * places them; a deployment's own footer stays with the conversation that always showed it.
 */
function renderFooter(placement: 'full' | 'composer' | 'band') {
  if (placement === 'band') {
    return <Footer configuredOnly />;
  }
  if (placement === 'composer') {
    return (
      <Footer className="text-text-muted hidden flex-wrap items-center justify-center gap-2 px-2 pb-2 text-center text-xs sm:flex" />
    );
  }
  return <Footer />;
}

function warmMessages() {
  preloadMessages().catch(() => undefined);
}

function ChatViewPane({
  index = 0,
  project,
  routePending = false,
  conversationId,
  messages,
  isLoading,
}: ChatViewProps & {
  conversationId?: string;
  messages: TMessage[] | null;
  isLoading: boolean;
}) {
  const { saveDrafts } = useChatSettings();
  const enterToSend = useRecoilValue(store.enterToSend);
  const autoSendText = useRecoilValue(store.autoSendText);
  const speechSettingsInitialized = useRecoilValue(store.speechSettingsInitialized);
  const centerFormOnLanding = useRecoilValue(store.centerFormOnLanding);
  const pendingAction = useAtomValue(
    pendingApprovalActionFamily(conversationId ?? Constants.NEW_CONVO),
  );

  /** Whether this is the new chat screen, decided as the pane itself decides it: the router stays at `/c/new` for a chat that was
   *  started there, so its address says nothing. The line above the composer and the right panel both take this one. */
  const { isLanding: newChat } = getChatPaneView({
    conversationId,
    isLoading,
    hasMessages: (messages?.length ?? 0) > 0,
  });

  /** A routed conversation shows its messages as soon as they arrive, so the list's code
   *  loads alongside them instead of after. */
  const routedConversation = conversationId != null && conversationId !== Constants.NEW_CONVO;
  useEffect(() => {
    if (routedConversation) {
      preloadMessages().catch(() => undefined);
    }
  }, [routedConversation]);

  /** The welcome screen reserves the message column's scrollbar band before any
   *  column exists to measure it (see the column classes in `ChatPane`). */
  useScrollbarGutterSeed();

  /** A conversation carries a footer only for configured content, and the
   *  composer's clearance has to account for the bar when it does, including
   *  before the config answers, so a cold load does not jump. */
  const configuredFooter = useConfiguredFooter();
  const landingFooter = useLandingFooter();

  const methods = useForm<ChatFormValues>({
    defaultValues: { text: '' },
  });

  const fileMap = useFileMapContext();
  const chat = useChatContext();
  const target = useTarget(chat.conversation, chat.setConversation);
  const agentsMap = useAgentsMapContext();
  const assistantsMap = useAssistantsMapContext();
  const selectedAgents = useMemo(
    () =>
      target.agent
        ? {
            ...agentsMap,
            /* TENANT-ONLY: what the list says of it (`notOffered`) is not in the agent read by id. */
            [target.agent.id]: { ...agentsMap?.[target.agent.id], ...target.agent },
          }
        : agentsMap,
    [agentsMap, target.agent],
  );
  const selectedAssistants = useMemo(
    () =>
      target.assistant && chat.conversation?.endpoint
        ? {
            ...assistantsMap,
            [chat.conversation.endpoint]: {
              ...assistantsMap?.[chat.conversation.endpoint],
              [target.assistant.id]: target.assistant,
            },
          }
        : assistantsMap,
    [assistantsMap, target.assistant, chat.conversation?.endpoint],
  );
  const addedChatHelpers = useAddedResponse();
  const addedTarget = useTarget(addedChatHelpers.conversation, addedChatHelpers.setConversation);
  const readiness = useMemo(
    () => ({
      ready: target.ready && (addedChatHelpers.conversation == null || addedTarget.ready),
      pending: target.pending || (addedChatHelpers.conversation != null && addedTarget.pending),
      failed: target.failed || (addedChatHelpers.conversation != null && addedTarget.failed),
      retry: () => {
        target.retry();
        if (addedChatHelpers.conversation) addedTarget.retry();
      },
    }),
    [target, addedTarget, addedChatHelpers.conversation],
  );

  return (
    <TargetContext.Provider value={readiness}>
      <AgentsMapContext.Provider value={selectedAgents}>
        <AssistantsMapContext.Provider value={selectedAssistants}>
          <AskHost saveDrafts={saveDrafts}>
            <ChatFormProvider {...methods}>
              <ComposerRestoreProvider>
                <QueuedTurnPortalProvider>
                  <AddedChatContext.Provider value={addedChatHelpers}>
                    <DecisionsProvider
                      conversationId={conversationId}
                      isSubmitting={chat.isSubmitting}
                    >
                      <ApprovalProvider pendingAction={pendingAction}>
                        <Presentation routePending={routePending} newChat={newChat}>
                          <TraceSurface conversationId={conversationId}>
                            <ChatScreen
                              index={index}
                              conversationId={conversationId}
                              messages={messages}
                              fileMap={fileMap}
                              isLoading={isLoading}
                              project={project}
                              landingFooter={landingFooter}
                              configuredFooter={configuredFooter}
                              renderHeader={({ parentConversationId, readOnly }) => (
                                <Header
                                  parentConversationId={parentConversationId}
                                  readOnly={readOnly}
                                  routePending={routePending}
                                />
                              )}
                              renderBadge={(projectId) => <ProjectBadge projectId={projectId} />}
                              renderMessages={renderMessages}
                              landing={<Landing centerFormOnLanding={centerFormOnLanding} />}
                              renderColumn={(column, { isLanding }) => (
                                <OwnerTextProvider
                                  messages={messages}
                                  conversationId={conversationId}
                                  isSubmitting={chat.isSubmitting}
                                >
                                  {/* The welcome screen only, behind its column: a theme's
                                backdrop covers the greeting and the composer together and
                                goes with them on the first message. It paints nothing unless
                                the theme asks and the build registers one. */}
                                  {isLanding && <WelcomeBackdrop />}
                                  {column}
                                </OwnerTextProvider>
                              )}
                              renderComposer={({
                                isLanding,
                                footerBelow,
                                project,
                                placeholder,
                              }) => (
                                /* Typing a first message is the cue that the list is next. */
                                <div className="contents" onFocusCapture={warmMessages}>
                                  <ChatQuestions
                                    started={!newChat}
                                    submitting={chat.isSubmitting}
                                  />
                                  <BrowserStrip />
                                  {/* TENANT-ONLY: a chat of a deleted agent of the person's own has no composer. */}
                                  <KeyNeeded>
                                    <GoneAgent conversation={chat.conversation}>
                                      <ChatForm
                                        index={index}
                                        routePending={routePending}
                                        placeholder={placeholder}
                                        project={project}
                                        isLandingPage={isLanding}
                                        enterToSend={enterToSend}
                                        autoSendText={autoSendText}
                                        speechSettingsInitialized={speechSettingsInitialized}
                                        footerBelow={footerBelow}
                                        centerFormOnLanding={centerFormOnLanding}
                                      />
                                    </GoneAgent>
                                  </KeyNeeded>
                                </div>
                              )}
                              /* Under rows that wait (`Initiative`) the composer stays on screen, however many there are. */
                              landingBandClassName={cn(
                                '[:has([data-initiative])~&]:sticky [:has([data-initiative])~&]:bottom-0 [:has([data-initiative])~&]:bg-surface-canvas',
                                centerFormOnLanding && 'sm:mb-auto',
                              )}
                              renderFooter={renderFooter}
                            />
                          </TraceSurface>
                        </Presentation>
                      </ApprovalProvider>
                    </DecisionsProvider>
                  </AddedChatContext.Provider>
                </QueuedTurnPortalProvider>
              </ComposerRestoreProvider>
            </ChatFormProvider>
          </AskHost>
        </AssistantsMapContext.Provider>
      </AgentsMapContext.Provider>
    </TargetContext.Provider>
  );
}

function ChatView(props: ChatViewProps) {
  const { index = 0, historyReady = true } = props;
  const { conversationId: routed } = useParams();
  const held = useRecoilValue(store.conversationIdByIndex(index));
  const left = useLeftRoute(routed, held);
  /* TENANT-ONLY: a pane gone to a new chat ahead of the address, as after a delete, is read as the new chat it holds. */
  const conversationId = left && held === Constants.NEW_CONVO ? held : routed;

  return (
    <ChatSessionProvider index={index} conversationId={conversationId} historyReady={historyReady}>
      {({ messages, isLoading }) => (
        <>
          <ChatViewPane
            {...props}
            conversationId={conversationId}
            messages={messages}
            isLoading={isLoading}
          />
          {/* TENANT-ONLY: back to a new project's page once its first words are taken. */}
          {sendingProject() != null ? <FirstBriefReturn index={index} /> : null}
        </>
      )}
    </ChatSessionProvider>
  );
}

export default memo(ChatView);
