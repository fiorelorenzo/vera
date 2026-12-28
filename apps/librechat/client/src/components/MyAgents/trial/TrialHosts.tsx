/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md, "Trying an agent".
 *
 * The head's own chat (its pane hooks, stream, message list and composer) set up to run beside a sheet, on a pane of its
 * own: the pane's conversation is held here and never in the app's store, so nothing about it is remembered for the next
 * chat; nothing it does moves the page, writes a list or keeps a draft; and its rows offer nothing that would copy,
 * change or schedule a chat that will not be there.
 */
import { useMemo, useContext, createContext } from 'react';
import { useForm } from 'react-hook-form';
import { MessagesHostProvider } from '@librechat/chat/react';
import type {
  ChatHost,
  StreamHost,
  ChatContract,
  MessagesHost,
  EventServicesParams,
} from '@librechat/chat/react';
import type { TConversation } from 'librechat-data-provider';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type { AddedChatContract } from '~/hooks/Chat/contract';
import type { ChatFormValues } from '~/common';
import { ChatSettingsContext, useChatSettings } from '~/Providers/ChatSettingsContext';
import { StreamHostProvider, appStreamHost } from '~/Providers/StreamHostContext';
import { ChatHostProvider, appChatHost } from '~/Providers/ChatHostContext';
import { appMessagesHost } from '~/Providers/MessagesHostContext';
import { AddedChatContext } from '~/Providers/AddedChatContext';
import { ChatFormProvider } from '~/Providers/ChatFormContext';
import useEventServices from '~/hooks/SSE/services';

/** The pane the trial runs on: the chat's own is 0, its added one 1. */
export const TRIAL_PANE = 7;

export type TrialPane = {
  conversation: TConversation | null;
  setConversation: Dispatch<SetStateAction<TConversation | null>>;
};

const TrialPaneContext = createContext<TrialPane>({
  conversation: null,
  setConversation: () => undefined,
});

const useTrialConversation = () => useContext(TrialPaneContext).conversation;
const useTrialPaneState = () => useContext(TrialPaneContext);
const ignore = () => undefined;
const nothing = () => null;

/** A trial is never a chat of a project, never moves the page and never takes the new chat's tool switches. */
const useTrialTurnServices: ChatHost['useTurnServices'] = (args) => ({
  ...appChatHost.useTurnServices(args),
  isTemporary: true,
  openNewChat: ignore,
  getRouteProjectId: nothing,
  getEphemeralAgent: nothing,
  canSubmit: () => true,
  releaseFiles: ignore,
  clearFilesToDelete: ignore,
});

/** The pane never starts a chat of its own: the panel puts the conversation in it. */
const noNewConversation: ChatContract['newConversation'] = ignore;

const trialChatHost: ChatHost = {
  ...appChatHost,
  useNewConversation: () => noNewConversation,
  useTurnServices: useTrialTurnServices,
};

function useTrialEventServices(params: EventServicesParams) {
  const services = useEventServices(params);
  return useMemo(
    () => ({
      ...services,
      /* The page stays the sheet's, whatever the stream does. */
      navigation: { pathname: '/agents', conversationId: undefined, navigate: ignore },
      drafts: { ...services.drafts, save: ignore, adopt: ignore },
      focus: { ...services.focus, focusComposer: ignore },
    }),
    [services],
  );
}

const trialStreamHost: StreamHost = { ...appStreamHost, useEventServices: useTrialEventServices };

const noAdded: AddedChatContract = {
  conversation: null,
  setConversation: ignore,
  generateConversation: () => ({}) as TConversation,
};

export default function TrialHosts({
  pane,
  face,
  children,
}: {
  pane: TrialPane;
  /** Who answers, as the sheet shows it now. */
  face: ReactNode;
  children: ReactNode;
}) {
  const settings = useChatSettings();
  const form = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  const trialSettings = useMemo(
    () => ({
      ...settings,
      isTemporary: true,
      setIsTemporary: ignore,
      saveDrafts: false,
      getEphemeralAgent: nothing,
      addedConversation: null,
      resetVisibleArtifacts: ignore,
      usePaneConversation: useTrialConversation,
      usePaneConversationState: useTrialPaneState,
    }),
    [settings],
  );
  const messagesHost = useMemo<MessagesHost>(
    () => ({
      ...appMessagesHost,
      useIsReadOnlyChat: () => true,
      useForkConversation: nothing,
      /* No rail of the thread's turns: the column is narrow and the thread short. */
      useConversationMessages: ignore,
      renderRecurring: nothing,
      renderMessageIcon: (props) =>
        props.iconData?.isCreatedByUser === true ? appMessagesHost.renderMessageIcon(props) : face,
    }),
    [face],
  );
  return (
    <TrialPaneContext.Provider value={pane}>
      <ChatSettingsContext.Provider value={trialSettings}>
        <ChatHostProvider host={trialChatHost}>
          <StreamHostProvider host={trialStreamHost}>
            <MessagesHostProvider host={messagesHost}>
              <AddedChatContext.Provider value={noAdded}>
                <ChatFormProvider {...form}>{children}</ChatFormProvider>
              </AddedChatContext.Provider>
            </MessagesHostProvider>
          </StreamHostProvider>
        </ChatHostProvider>
      </ChatSettingsContext.Provider>
    </TrialPaneContext.Provider>
  );
}
