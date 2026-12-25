import { memo } from 'react';
import { Feather } from 'lucide-react';
import { EModelEndpoint, isAssistantsEndpoint } from 'librechat-data-provider';
import { pxToRem, AssistantIcon, ProviderAvatar } from '@librechat/client';
import type { IconProps } from '~/common';
import { useProviderIcon } from '~/hooks/Endpoint';
import { VoiceAvatar } from '~/components/Face';
import { cn } from '~/utils';

/**
 * The avatar is decorative: the turn header names the voice next to it, and the header marks the avatar `aria-hidden`. A tooltip
 * anchor here is a focusable element inside that hidden span (axe `aria-hidden-focus`), so the avatar is a plain box.
 */
const MessageEndpointIcon: React.FC<IconProps> = (props) => {
  const {
    error,
    iconURL = '',
    endpoint,
    size = 30,
    model = '',
    assistantName,
    agentName,
    agentId,
    answer,
    endpointsConfig,
  } = props;
  const { provider, imageURL } = useProviderIcon({ endpoint, iconURL, endpointsConfig });

  const assistantsIcon = {
    icon: iconURL ? (
      <div className="relative flex h-6 w-6 items-center justify-center">
        <div
          style={{ width: pxToRem(size), height: pxToRem(size) }}
          className={cn('overflow-hidden rounded-full', props.className ?? '')}
        >
          <img
            className="avatar-stroke h-full w-full object-cover"
            src={iconURL}
            alt={assistantName}
            style={{ height: '80', width: '80' }}
          />
        </div>
      </div>
    ) : (
      <div className="h-6 w-6">
        <div className="avatar-stroke flex h-6 w-6 items-center justify-center overflow-hidden rounded-full">
          <AssistantIcon className="text-text-tertiary h-2/3 w-2/3" />
        </div>
      </div>
    ),
    name: endpoint,
  };

  const agentsIcon = {
    icon: (
      <VoiceAvatar
        agentId={agentId}
        iconURL={iconURL}
        motion={answer ? 'answer' : undefined}
        frame={(face) => (
          <div className="relative flex h-6 w-6 items-center justify-center">
            <div
              style={{ width: pxToRem(size), height: pxToRem(size) }}
              className={cn('shrink-0', props.className ?? '')}
            >
              {face}
            </div>
          </div>
        )}
        fallback={
          iconURL ? (
            <div className="relative flex h-6 w-6 items-center justify-center">
              <div
                style={{ width: pxToRem(size), height: pxToRem(size) }}
                className={cn('overflow-hidden rounded-full', props.className ?? '')}
              >
                <img
                  className="avatar-stroke h-full w-full object-cover"
                  src={iconURL}
                  alt={agentName}
                  style={{ height: '80', width: '80' }}
                />
              </div>
            </div>
          ) : (
            <div className="h-6 w-6">
              <div className="avatar-stroke flex h-6 w-6 items-center justify-center overflow-hidden rounded-full">
                <Feather className="text-text-tertiary h-2/3 w-2/3" aria-hidden="true" />
              </div>
            </div>
          )
        }
      />
    ),
    name: endpoint,
  };

  const errorBadge = error === true && (
    <span className="border-surface-primary bg-status-error-strong text-text-on-status text-3xs absolute inset-e-0 top-[1.25rem] -me-2 flex h-3 w-3 items-center justify-center rounded-full border">
      !
    </span>
  );

  if (isAssistantsEndpoint(endpoint)) {
    return assistantsIcon.icon;
  }

  if (endpoint === EModelEndpoint.agents) {
    return agentsIcon.icon;
  }

  if (imageURL != null) {
    return (
      <div
        title={endpoint ?? ''}
        style={{
          width: pxToRem(size),
          height: pxToRem(size),
        }}
        className={cn(
          'text-text-primary relative flex h-9 w-9 items-center justify-center rounded-sm p-1',
          props.className ?? '',
        )}
      >
        <div className="h-6 w-6">
          <div className="overflow-hidden rounded-full">
            <img className="h-full w-full object-contain" src={imageURL} alt={`${endpoint} Icon`} />
          </div>
        </div>
        {errorBadge}
      </div>
    );
  }

  return (
    <ProviderAvatar provider={provider} model={model} size={size} className={props.className}>
      {errorBadge}
    </ProviderAvatar>
  );
};

export default memo(MessageEndpointIcon);
