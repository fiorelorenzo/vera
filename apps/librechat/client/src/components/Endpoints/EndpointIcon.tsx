import { getEndpointField, isAssistantsEndpoint, isAgentsEndpoint } from 'librechat-data-provider';
import type {
  TPreset,
  TConversation,
  TAgentsMap,
  TAssistantsMap,
  TEndpointsConfig,
} from 'librechat-data-provider';
import RunningLoader from '~/components/Endpoints/RunningLoader';
import ConvoIconURL from '~/components/Endpoints/ConvoIconURL';
import { getAgentAvatarUrl, getIconEndpoint } from '~/utils';
import MinimalIcon from '~/components/Endpoints/MinimalIcon';
import { resolveProviderIcon } from '~/hooks/Endpoint';
import { isImageURL } from '~/utils/icons';
import { VoiceAvatar } from '~/components/Face';

const emptyEndpointsConfig = {} as TEndpointsConfig;

export default function EndpointIcon({
  conversation,
  endpointsConfig = emptyEndpointsConfig,
  className = 'me-0',
  assistantMap,
  agentsMap,
  context,
  size = 20,
  faceWorking,
}: {
  conversation: TConversation | TPreset | null;
  endpointsConfig: TEndpointsConfig;
  containerClassName?: string;
  context?: 'message' | 'nav' | 'landing' | 'menu-item';
  assistantMap?: TAssistantsMap;
  agentsMap?: TAgentsMap;
  className?: string;
  size?: number;
  /** The conversation is running (a sidebar row): the loader, or a voice's face in the pose of work. */
  faceWorking?: boolean;
}) {
  const convoIconURL = conversation?.iconURL ?? '';
  const originalEndpoint = conversation?.endpoint;
  let endpoint = originalEndpoint;
  endpoint = getIconEndpoint({ endpointsConfig, iconURL: convoIconURL, endpoint });

  const endpointIconURL = getEndpointField(endpointsConfig, endpoint, 'iconURL');
  const { provider } = resolveProviderIcon({ endpoint, endpointsConfig });

  const agent = isAgentsEndpoint(endpoint) ? agentsMap?.[conversation?.agent_id ?? ''] : null;
  const assistant = isAssistantsEndpoint(endpoint)
    ? assistantMap?.[endpoint]?.[conversation?.assistant_id ?? '']
    : null;
  const agentAvatar = getAgentAvatarUrl(agent) ?? '';
  const agentName = agent?.name ?? '';
  const assistantAvatar = (assistant && (assistant.metadata?.avatar as string)) || '';
  const assistantName = assistant && (assistant.name ?? '');
  const entityAvatar = agentAvatar || assistantAvatar;
  const entityName = agentName || assistantName || '';
  const hasCustomIcon =
    isImageURL(convoIconURL) || (convoIconURL !== '' && convoIconURL !== originalEndpoint);

  /* A voice's chat draws the avatar the voice has now: the address stored with the chat is the one
     it had when the chat was saved, which an avatar uploaded again no longer answers. */
  const storedIconURL = hasCustomIcon ? convoIconURL : entityAvatar || convoIconURL;
  const iconURL = agentAvatar && isImageURL(storedIconURL) ? agentAvatar : storedIconURL;

  if (isImageURL(iconURL)) {
    return (
      <ConvoIconURL
        iconURL={iconURL}
        modelLabel={entityName || conversation?.chatGptLabel || conversation?.modelLabel || ''}
        provider={provider}
        context={context}
        assistantAvatar={assistantAvatar}
        assistantName={assistantName ?? ''}
        agentAvatar={agentAvatar}
        agentName={agentName}
        agentId={agent?.id}
        faceConversationId={conversation?.conversationId}
        faceWorking={faceWorking}
      />
    );
  }

  return (
    <VoiceAvatar
      agentId={agent?.id}
      running={faceWorking}
      conversationId={conversation?.conversationId}
      frame={(face) => (
        <div className={className} style={{ width: size, height: size }}>
          {face}
        </div>
      )}
      fallback={
        faceWorking ? (
          <RunningLoader />
        ) : (
          <MinimalIcon
            iconURL={endpointIconURL}
            endpoint={endpoint}
            endpointsConfig={endpointsConfig}
            model={conversation?.model}
            error={false}
            className={className}
            size={size}
            isCreatedByUser={false}
            chatGptLabel={undefined}
            modelLabel={undefined}
          />
        )
      }
    />
  );
}
