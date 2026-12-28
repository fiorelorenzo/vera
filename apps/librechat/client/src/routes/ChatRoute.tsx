import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { useRecoilCallback } from 'recoil';
import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, useToastContext } from '@librechat/client';
import { Constants, isForcedTemporaryRetention } from 'librechat-data-provider';
import { submissionByIndex } from '@librechat/chat/react';
import type { TPreset } from 'librechat-data-provider';
import {
  mergeQuerySettingsWithSpec,
  processValidSettings,
  getDefaultModelSpec,
  getModelSpecPreset,
  getLocalStorageItems,
  hasModelSelection,
  isNotFoundError,
  isTemporaryConversation,
  logger,
  clearMessagesCache,
} from '~/utils';
import { firstSpec, isOwnAgentId, isOwnVoice } from '~/utils/ownAgents';
import {
  usePrefetchConversationMessages,
  useGetConvoIdQuery,
  useGetStartupConfig,
  useGetEndpointsQuery,
  useGetPresetsQuery,
  useProjectQuery,
} from '~/data-provider';
import { useIdChangeEffect, useAppStartup, useNewConvo, useLocalize } from '~/hooks';
import { ToolCallsMapProvider, useAgentsMapContext } from '~/Providers';
import ChatView from '~/components/Chat/ChatView';
import { mainTextareaId, NotificationSeverity } from '~/common';
import useAuthRedirect from './useAuthRedirect';
import temporaryStore from '~/store/temporary';
import store from '~/store';
import { Loading } from '~/components/Loading';
import { COPIED_AT } from '~/components/Boot/bootCopy';

const isValidChatProjectId = (projectId: string | null): projectId is string =>
  projectId != null && /^[a-f\d]{24}$/i.test(projectId);

/** What a new chat is set up as when nobody picked: the default voice and what it is bound to. */
const defaultSetup = (startupConfig: Parameters<typeof getDefaultModelSpec>[0]): string => {
  const result = getDefaultModelSpec(startupConfig);
  const spec = result?.default ?? result?.last ?? result?.softDefault;
  return JSON.stringify([spec?.name, spec?.preset]);
};

export default function ChatRoute() {
  const startupQuery = useGetStartupConfig();
  const startupConfig = startupQuery.data;
  const { isAuthenticated, user, roles } = useAuthRedirect();
  const queryClient = useQueryClient();

  const setIsTemporary = useRecoilCallback(
    ({ set }) =>
      (value: boolean) => {
        set(temporaryStore.isTemporary, value);
      },
    [],
  );
  const index = 0;
  const [searchParams, setSearchParams] = useSearchParams();
  const agentsMap = useAgentsMapContext();
  /* TENANT-ONLY: the agent a link asked for, kept while the address is consumed before the list of agents has arrived. */
  const inAddress = searchParams.get('agent_id');
  const [linked, setLinked] = useState(inAddress);
  if (inAddress != null && inAddress !== linked) {
    setLinked(inAddress);
  }
  const { conversationId = '' } = useParams();
  const projectIdParam = searchParams.get('projectId');
  const chatProjectId = isValidChatProjectId(projectIdParam) ? projectIdParam : null;
  useIdChangeEffect(conversationId);
  usePrefetchConversationMessages(conversationId, isAuthenticated);
  const { hasSetConversation, conversation } = store.useCreateConversationAtom(index);
  const [routeState, setRouteState] = useState({
    conversationId,
    pending:
      conversationId !== Constants.NEW_CONVO && conversation?.conversationId !== conversationId,
  });
  /** History navigation changes the route without running the sidebar's conversation setter.
   * Only a route change may request reconciliation: a newly submitted conversation can acquire
   * its server id before the URL catches up, and must not be reset to a new chat. */
  if (routeState.conversationId !== conversationId) {
    setRouteState({ conversationId, pending: conversation?.conversationId !== conversationId });
  } else if (routeState.pending && conversation?.conversationId === conversationId) {
    setRouteState({ conversationId, pending: false });
  }
  useAppStartup({ startupConfig, user });
  const { newConversation } = useNewConvo();
  /** TENANT-ONLY (components/Boot): the new chat was set up from the device's copy of the config, until the fresh one answers. */
  const setUpFromCopy = useRef<{ spec: string; setup: string } | null>(null);
  /** TENANT-ONLY: the spec of a link the config was asked for again, and the one it has answered for. */
  const rereading = useRef<string>();
  const [reread, setReread] = useState<string>();
  const jotaiStore = useStore();
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const projectQuery = useProjectQuery(chatProjectId, {
    enabled: isAuthenticated && Boolean(chatProjectId),
    retry: false,
    staleTime: 30000,
    cacheTime: 300000,
  });
  /**
   * The scoped project is *confirmed gone* — a not-found/not-owned (404) response,
   * or a success that resolved to a different/empty project. Transient failures
   * (500, network, auth refresh race) are deliberately excluded: this query runs with
   * `retry: false`, so treating any error as "gone" would unscope a valid project on
   * a single blip.
   */
  const projectNotFound = projectQuery.isError && isNotFoundError(projectQuery.error);
  /**
   * Trust the scope when the project resolves to itself, and keep showing it through
   * transient errors via React Query's retained data — but never for a project that
   * is confirmed gone (otherwise the deleted project's chip lingers).
   */
  const verifiedChatProjectId =
    !projectNotFound && projectQuery.data?._id === chatProjectId ? chatProjectId : null;
  const projectTemplate = useMemo(
    () => (verifiedChatProjectId ? { chatProjectId: verifiedChatProjectId } : {}),
    [verifiedChatProjectId],
  );

  /**
   * The scoped project is gone even though the URL still carries `?projectId`. Drop
   * the param so the new-chat landing reverts to an unscoped chat — otherwise the
   * stale chip lingers and sends target a dead project.
   */
  const projectScopeMissing =
    Boolean(chatProjectId) &&
    conversationId === Constants.NEW_CONVO &&
    (projectNotFound || (projectQuery.isSuccess && projectQuery.data?._id !== chatProjectId));

  useEffect(() => {
    if (!projectScopeMissing) {
      return;
    }
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.delete('projectId');
        return next;
      },
      { replace: true },
    );
  }, [projectScopeMissing, setSearchParams]);

  const initialConvoQuery = useGetConvoIdQuery(conversationId, {
    enabled:
      isAuthenticated &&
      conversationId !== Constants.NEW_CONVO &&
      (!hasSetConversation.current || routeState.pending),
  });
  const endpointsQuery = useGetEndpointsQuery({ enabled: isAuthenticated });
  // Capture stored intent once per route/account, before startup writes defaults.
  const storedSelection = useMemo(
    () => getLocalStorageItems().lastConversationSetup,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationId, user?.id],
  );
  const presetsQuery = useGetPresetsQuery({ enabled: isAuthenticated });

  const isTemporaryChat = isTemporaryConversation(conversation);
  const forceTemporaryChat = isForcedTemporaryRetention(startupConfig?.interface?.retentionMode);

  useEffect(() => {
    if (conversationId === Constants.NEW_CONVO) {
      setIsTemporary(forceTemporaryChat);
    } else if (forceTemporaryChat || isTemporaryChat) {
      setIsTemporary(true);
    } else {
      setIsTemporary(false);
    }
  }, [conversationId, isTemporaryChat, setIsTemporary, forceTemporaryChat]);

  /* TENANT-ONLY: with one builder, an old address of an agent the person is no longer offered leads to the Agents page. The
   * list of agents is the head's answer to which they are (`agentsMap`), so nothing is said before it arrives. */
  const offeredNowhere =
    startupConfig?.ownAgents === true &&
    conversationId === Constants.NEW_CONVO &&
    linked?.startsWith('agent_') === true &&
    !isOwnAgentId(linked) &&
    (inAddress === linked || conversation?.agent_id === linked) &&
    agentsMap != null &&
    (!agentsMap[linked] || agentsMap[linked]?.notOffered === true);

  /** This effect is mainly for the first conversation state change on first load of the page.
   *  Adjusting this may have unintended consequences on the conversation state.
   */
  useEffect(() => {
    // Wait for roles to load so hasAgentAccess has a definitive value in useNewConvo
    const rolesLoaded = roles?.USER != null && (!user?.role || roles?.[user.role] != null);
    const isNewConvo = conversationId === Constants.NEW_CONVO;
    const isDraftNewConvo = conversation?.conversationId === Constants.NEW_CONVO;
    const draftProjectMismatch = verifiedChatProjectId
      ? conversation?.chatProjectId !== verifiedChatProjectId
      : conversation?.chatProjectId != null;
    const newConvoNeedsInit =
      isNewConvo && (!conversation || (isDraftNewConvo && draftProjectMismatch));
    /* The fresh config no longer names the voice the copy did: set the chat up again, unless the person has typed, picked
     * or sent in the meantime. The copy is marked as never fetched (`updatedAt` 0). A sent turn leaves the composer empty
     * and, until the router catches up, the route on `new`: it is the pane's submission that says it. */
    let defaultMoved = false;
    const copied = setUpFromCopy.current;
    if (copied != null && startupQuery.dataUpdatedAt > COPIED_AT) {
      setUpFromCopy.current = null;
      const composer = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
      defaultMoved =
        isNewConvo &&
        isDraftNewConvo &&
        conversation?.spec === copied.spec &&
        !composer?.value &&
        !jotaiStore.get(submissionByIndex(index))?.userMessage &&
        defaultSetup(startupConfig) !== copied.setup;
    }
    const shouldSetConvo =
      (startupConfig &&
        rolesLoaded &&
        (!hasSetConversation.current || newConvoNeedsInit || defaultMoved || routeState.pending)) ??
      false;
    // Configuration and permissions resolve independently of discovery.
    /* TENANT-ONLY: setting a chat up writes the address, which would take the redirect back. */
    if (!shouldSetConvo || offeredNowhere) {
      return;
    }

    if (isNewConvo && chatProjectId && projectQuery.isLoading) {
      return;
    }

    const queryParams: Record<string, string> = {};
    searchParams.forEach((value, key) => {
      if (key !== 'prompt' && key !== 'q' && key !== 'submit' && key !== 'projectId') {
        queryParams[key] = value;
      }
    });
    // TENANT-ONLY: with the voice picker off a link cannot start a chat on another voice, which the head would refuse; an agent
    // of the person's own is not one.
    if (startupConfig?.voicePicker === false && !isOwnVoice(queryParams.spec)) {
      delete queryParams.spec;
    }
    /* TENANT-ONLY: a link to an agent of one's own that is not here opens a new chat with the first agent, and says so. */
    const specList = startupConfig?.modelSpecs?.list ?? [];
    const notHere =
      isNewConvo &&
      isOwnVoice(queryParams.spec) &&
      !specList.some((spec) => spec.name === queryParams.spec);
    /* The config in hand may be from before the agent was made: it is read once more before saying so. */
    const asked = queryParams.spec;
    if (notHere && reread !== asked) {
      if (rereading.current !== asked) {
        rereading.current = asked;
        void startupQuery.refetch().finally(() => setReread(asked));
      }
      return;
    }
    const instead = notHere ? firstSpec(specList) : undefined;
    if (notHere) {
      delete queryParams.spec;
    }
    const querySettings = processValidSettings(queryParams);

    const getNewConvoPreset = () => {
      if (instead) {
        return getModelSpecPreset(instead);
      }
      /** A spec named in the URL is an explicit selection: it must resolve to its own
       * full preset, or stale last-selection state (endpoint/agent) fills the gaps.
       * Names absent from the client config (e.g. `showInMenu: false`) stay in the
       * query settings untouched, since they remain resolvable server-side by name. */
      const urlSpec = querySettings.spec
        ? startupConfig?.modelSpecs?.list?.find((spec) => spec.name === querySettings.spec)
        : undefined;

      const result = urlSpec ? undefined : getDefaultModelSpec(startupConfig);
      const spec = urlSpec ?? result?.default ?? result?.last ?? result?.softDefault;
      const specPreset = spec ? getModelSpecPreset(spec) : undefined;

      if (Object.keys(querySettings).length > 0) {
        return mergeQuerySettingsWithSpec(specPreset, querySettings);
      }
      if (specPreset) {
        return specPreset;
      }
      return presetsQuery.data?.find((preset) => preset.defaultPreset) ?? storedSelection;
    };

    const hasPresetSelection =
      hasModelSelection(querySettings) || getDefaultModelSpec(startupConfig) != null;
    if (isNewConvo && !hasPresetSelection && !presetsQuery.isFetched) {
      return;
    }

    if (isNewConvo && endpointsQuery.data) {
      const preset = getNewConvoPreset();

      logger.log('conversation', 'ChatRoute, new convo effect', conversation);
      clearMessagesCache(queryClient, conversation?.conversationId);
      newConversation({
        keepComposerState: true,
        template: projectTemplate,
        ...(preset ? { preset } : {}),
      });
      if (startupQuery.dataUpdatedAt === COPIED_AT && preset?.spec) {
        setUpFromCopy.current = { spec: preset.spec, setup: defaultSetup(startupConfig) };
      }

      hasSetConversation.current = true;
      if (notHere) {
        /* The address still names it, and the composer would set the chat up on it again (`useQueryParams`). */
        setSearchParams(
          (params) => {
            const next = new URLSearchParams(params);
            next.delete('spec');
            return next;
          },
          { replace: true },
        );
      }
      if (instead) {
        showToast({
          message: localize('com_own_agents_new_chat_instead', { name: instead.label }),
          severity: NotificationSeverity.INFO,
        });
      }
    } else if (initialConvoQuery.data && endpointsQuery.data) {
      logger.log('conversation', 'ChatRoute initialConvoQuery', initialConvoQuery.data);
      newConversation({
        template: initialConvoQuery.data,
        /* this is necessary to load all existing settings */
        preset: initialConvoQuery.data as TPreset,
        keepComposerState: true,
      });
      hasSetConversation.current = true;
    } else if (
      conversationId &&
      endpointsQuery.data &&
      initialConvoQuery.isError &&
      isNotFoundError(initialConvoQuery.error)
    ) {
      const result = getDefaultModelSpec(startupConfig);
      const spec = result?.default ?? result?.last ?? result?.softDefault;
      showToast({
        message: localize('com_ui_conversation_not_found'),
        severity: NotificationSeverity.WARNING,
      });
      logger.log(
        'conversation',
        'ChatRoute initialConvoQuery isNotFoundError',
        initialConvoQuery.error,
      );
      newConversation({
        keepComposerState: true,
        ...(spec ? { preset: getModelSpecPreset(spec) } : {}),
      });
      hasSetConversation.current = true;
    }
    /* Creates infinite render if all dependencies included due to newConversation invocations exceeding call stack before hasSetConversation.current becomes truthy */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversationId,
    routeState.pending,
    roles,
    user?.role,
    presetsQuery.data,
    presetsQuery.isFetched,
    startupConfig,
    startupQuery.dataUpdatedAt,
    initialConvoQuery.data,
    initialConvoQuery.isError,
    endpointsQuery.data,
    chatProjectId,
    projectQuery.data?._id,
    projectQuery.isLoading,
    projectTemplate,
    queryClient,
    conversation?.chatProjectId,
    conversation?.conversationId,
    reread,
    offeredNowhere,
  ]);

  if (!isAuthenticated) {
    return null;
  }

  // if not a conversation
  if (conversation?.conversationId === Constants.SEARCH) {
    return null;
  }
  // if conversationId is null
  if (!conversationId) {
    return null;
  }

  if (offeredNowhere) {
    return <Navigate to="/agents" replace />;
  }

  const routeFailure =
    (initialConvoQuery.isError && !initialConvoQuery.isFetching) ||
    startupQuery.isError ||
    endpointsQuery.isError;
  const retryRoute = () => {
    if (initialConvoQuery.isError) void initialConvoQuery.refetch();
    if (startupQuery.isError) void startupQuery.refetch();
    if (endpointsQuery.isError) void endpointsQuery.refetch();
  };

  return (
    <ToolCallsMapProvider conversationId={conversation?.conversationId ?? ''}>
      {routeState.pending && (
        <div className="flex h-screen items-center justify-center" aria-live="polite" role="status">
          {routeFailure ? (
            <div className="flex flex-col items-center gap-3" role="alert">
              <p>{localize('com_ui_conversation_load_error')}</p>
              <Button onClick={retryRoute}>{localize('com_ui_retry')}</Button>
            </div>
          ) : (
            <Loading label={localize('com_ui_loading')} />
          )}
        </div>
      )}
      <div hidden={routeState.pending} className={routeState.pending ? 'hidden' : 'contents'}>
        <ChatView
          index={index}
          project={verifiedChatProjectId ? projectQuery.data : undefined}
          routePending={routeState.pending || conversation == null}
          historyReady={
            conversationId === Constants.NEW_CONVO ||
            conversation?.conversationId === conversationId ||
            initialConvoQuery.data != null
          }
        />
      </div>
    </ToolCallsMapProvider>
  );
}
