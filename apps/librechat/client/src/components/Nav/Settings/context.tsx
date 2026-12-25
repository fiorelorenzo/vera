import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import {
  AgentCapabilities,
  Permissions,
  PermissionTypes,
  isTwoFactorPolicyProvider,
} from 'librechat-data-provider';
import type { SettingsContextValue } from './types';
import {
  useInitiativeQuery,
  useGetStartupConfig,
  usePullRequestConnectionStatus,
} from '~/data-provider';
import useProviderKeys from '../SettingsTabs/ProviderKeys/useProviderKeys';
import { useHasAccess, useAuthContext, useGetAgentsConfig } from '~/hooks';
import usePersonalizationAccess from '~/hooks/usePersonalizationAccess';
import { offeredServices } from '~/components/TenantSettings/accounts/ops';
import { STTEndpoints } from '~/common';
import { hasAnalyticsGtmId } from '~/store/analytics';
import store from '~/store';

/** Whether this browser can recognise speech itself (the Web Speech API, prefixed in some). */
function browserHasSpeechRecognition(): boolean {
  const scope = globalThis as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  return Boolean(scope.SpeechRecognition ?? scope.webkitSpeechRecognition);
}

export function useSettingsContext(): SettingsContextValue {
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { agentsConfig } = useGetAgentsConfig();
  const pullRequestConnection = usePullRequestConnectionStatus();
  const { hasAnyPersonalizationFeature, hasMemoryOptOut } = usePersonalizationAccess();

  const hasRemoteAgents = useHasAccess({
    permissionType: PermissionTypes.REMOTE_AGENTS,
    permission: Permissions.USE,
  });
  const hasMultiConvo = useHasAccess({
    permissionType: PermissionTypes.MULTI_CONVO,
    permission: Permissions.USE,
  });
  const hasPrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });

  const balanceEnabled = startupConfig?.balance?.enabled === true;
  const langfuseConnectionAccess = startupConfig?.langfuseConnectionAccess === true;
  const langfusePromptSyncAccess = startupConfig?.langfusePromptSyncAccess === true;
  const adminPanelURL = startupConfig?.adminPanelURL ?? '';
  const planAccountsEnabled = offeredServices(startupConfig?.modelChoices).length > 0;
  const quickPromptsEnabled = startupConfig?.quickPromptsEnabled === true;
  const initiativeAvailable = useInitiativeQuery().data?.available === true;
  const chatModelsEnabled =
    (startupConfig?.delegatedVoices?.length ?? 0) > 0 &&
    (startupConfig?.modelChoices?.length ?? 0) > 0;
  const isLocalProvider = user?.provider === 'local';
  const emailEnabled = startupConfig?.emailEnabled === true;
  const allowEmailChange = startupConfig?.allowEmailChange === true;
  const passkeyLoginEnabled = startupConfig?.passkeyLoginEnabled === true;
  /** Also while a stored grant outlives its app, so it can still be disconnected. */
  const hasPullRequestConnect =
    pullRequestConnection?.connected === true ||
    (startupConfig?.pullRequestsConnect != null && pullRequestConnection?.configured !== false);
  const twoFactorPolicyProvider = user != null && isTwoFactorPolicyProvider(user.provider);
  const twoFactorEnabled = user?.twoFactorEnabled === true;
  const allowAccountDeletion = startupConfig?.allowAccountDeletion !== false;
  const aboutEnabled = startupConfig?.interface?.buildInfo !== false;
  /* Offered only once the deployment has answered, matching the capability hook the alerts
     read: before then a toggle could store a preference, or raise the browser's permission
     prompt, for a capability the operator turns off. */
  const replyConfigLoaded = startupConfig != null;
  const replyNotificationsConfig = startupConfig?.interface?.replyNotifications;
  const replyTabBadgeAllowed = replyConfigLoaded && replyNotificationsConfig?.tabBadge !== false;
  const replyNotificationsAllowed =
    replyConfigLoaded && replyNotificationsConfig?.desktop !== false;
  const replyNotificationSoundAllowed =
    replyConfigLoaded && replyNotificationsConfig?.sound !== false;
  /* No toggle when the deployment granted consent for everyone: there is no choice to change. */
  const analyticsConfigured =
    hasAnalyticsGtmId(startupConfig?.analyticsGtmId) &&
    startupConfig?.interface?.analyticsConsent !== false;
  const hasRemoteAgentsBool = hasRemoteAgents === true;
  const hasMultiConvoBool = hasMultiConvo === true;
  const hasPromptsBool = hasPrompts === true;
  const engineTTS = useRecoilValue<string>(store.engineTTS);
  const engineSTT = useRecoilValue<string>(store.engineSTT);
  const sharedLinksEnabled = startupConfig?.sharedLinksEnabled === true;
  const sttAvailable = engineSTT !== STTEndpoints.browser || browserHasSpeechRecognition();
  const hasUserProvidedEndpoints = useProviderKeys().length > 0;
  const hasStatefulCodeSessions =
    agentsConfig?.capabilities.includes(AgentCapabilities.stateful_code_sessions) ?? false;

  return useMemo(
    () => ({
      balanceEnabled,
      hasAnyPersonalizationFeature,
      hasMemoryOptOut,
      hasStatefulCodeSessions,
      hasRemoteAgents: hasRemoteAgentsBool,
      hasUserProvidedEndpoints,
      hasMultiConvo: hasMultiConvoBool,
      hasPrompts: hasPromptsBool,
      isLocalProvider,
      emailEnabled,
      allowEmailChange,
      passkeyLoginEnabled,
      hasPullRequestConnect,
      isTwoFactorPolicyProvider: twoFactorPolicyProvider,
      twoFactorEnabled,
      allowAccountDeletion,
      aboutEnabled,
      engineTTS,
      langfuseConnectionAccess,
      langfusePromptSyncAccess,
      adminPanelURL,
      planAccountsEnabled,
      chatModelsEnabled,
      quickPromptsEnabled,
      initiativeAvailable,
      sharedLinksEnabled,
      sttAvailable,
      replyTabBadgeAllowed,
      replyNotificationsAllowed,
      replyNotificationSoundAllowed,
      analyticsConfigured,
    }),
    [
      balanceEnabled,
      hasAnyPersonalizationFeature,
      hasMemoryOptOut,
      hasStatefulCodeSessions,
      hasRemoteAgentsBool,
      hasUserProvidedEndpoints,
      hasMultiConvoBool,
      hasPromptsBool,
      isLocalProvider,
      emailEnabled,
      allowEmailChange,
      passkeyLoginEnabled,
      hasPullRequestConnect,
      twoFactorPolicyProvider,
      twoFactorEnabled,
      allowAccountDeletion,
      aboutEnabled,
      engineTTS,
      langfuseConnectionAccess,
      langfusePromptSyncAccess,
      adminPanelURL,
      planAccountsEnabled,
      chatModelsEnabled,
      quickPromptsEnabled,
      initiativeAvailable,
      sharedLinksEnabled,
      sttAvailable,
      replyTabBadgeAllowed,
      replyNotificationsAllowed,
      replyNotificationSoundAllowed,
      analyticsConfigured,
    ],
  );
}
