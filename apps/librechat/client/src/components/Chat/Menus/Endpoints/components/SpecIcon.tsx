import React, { memo } from 'react';
import { pxToRem, ProviderIcon } from '@librechat/client';
import type { TModelSpec, TEndpointsConfig } from 'librechat-data-provider';
import { EntityEndpointMark, isEntityEndpoint } from '~/components/Endpoints/EntityEndpointMark';
import { URLIcon } from '~/components/Endpoints/URLIcon';
import { useProviderIcon } from '~/hooks/Endpoint';
import { VoiceAvatar } from '~/components/Face';
import { getModelSpecIconURL } from '~/utils';

interface SpecIconProps {
  currentSpec: TModelSpec;
  endpointsConfig: TEndpointsConfig;
  /** Avatar of the agent this spec targets, used when the spec defines no icon of its own. */
  agentAvatarURL?: string;
}

const SpecIcon: React.FC<SpecIconProps> = ({ currentSpec, endpointsConfig, agentAvatarURL }) => {
  const iconURL = getModelSpecIconURL(currentSpec, agentAvatarURL);
  const endpoint = currentSpec.preset?.endpoint;
  const { provider, imageURL } = useProviderIcon({ endpoint, endpointsConfig, iconURL });
  const { provider: fallbackProvider } = useProviderIcon({ endpoint, endpointsConfig });

  let art: React.ReactNode;
  if (imageURL) {
    art = (
      <URLIcon
        iconURL={imageURL}
        altName={currentSpec.name}
        containerStyle={{ width: pxToRem(20), height: pxToRem(20) }}
        className="icon-md shrink-0 overflow-hidden rounded-full"
        provider={fallbackProvider}
      />
    );
  } else if (isEntityEndpoint(iconURL || endpoint)) {
    art = <EntityEndpointMark endpoint={iconURL || endpoint} />;
  } else {
    art = (
      <ProviderIcon
        provider={provider}
        model={currentSpec.preset?.model}
        size={20}
        className="icon-md shrink-0"
      />
    );
  }

  return (
    <VoiceAvatar
      voiceId={currentSpec.name}
      frame={(face) => (
        <div className="icon-md shrink-0" style={{ width: pxToRem(20), height: pxToRem(20) }}>
          {face}
        </div>
      )}
      fallback={art}
    />
  );
};

export default memo(SpecIcon);
