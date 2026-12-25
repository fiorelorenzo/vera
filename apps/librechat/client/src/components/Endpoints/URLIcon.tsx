import React, { memo, useState } from 'react';
import { pxToRem, ProviderIcon } from '@librechat/client';
import type { ProviderId } from 'librechat-data-provider';
import RunningLoader from '~/components/Endpoints/RunningLoader';
import { VoiceAvatar } from '~/components/Face';

/** Intrinsic fallback for parents without a definite size; `h-full w-full` scales it elsewhere. */
const FALLBACK_ICON_PX = 20;

export const URLIcon = memo(
  ({
    iconURL,
    altName,
    containerStyle = { width: pxToRem(FALLBACK_ICON_PX), height: pxToRem(FALLBACK_ICON_PX) },
    imageStyle = { width: '100%', height: '100%' },
    className = 'icon-md me-1 shrink-0 overflow-hidden rounded-full',
    provider,
    agentId,
    answer = false,
    branch,
    faceConversationId,
    faceWorking = false,
  }: {
    iconURL: string;
    altName?: string | null;
    className?: string;
    containerStyle?: React.CSSProperties;
    imageStyle?: React.CSSProperties;
    provider?: ProviderId | null;
    /** The voice drawn, where the caller knows its agent. */
    agentId?: string | null;
    /** The newest answer of the open chat, whose face moves. */
    answer?: boolean;
    branch?: string;
    /** The conversation a running row stands for. */
    faceConversationId?: string | null;
    /** The conversation is running: its row shows the loader, or the face in the pose of work. */
    faceWorking?: boolean;
  }) => {
    /* The address that failed, not a flag: a new address gets its own try. */
    const [failedURL, setFailedURL] = useState<string>();
    const imageError = failedURL === iconURL;

    const handleImageError = () => {
      setFailedURL(iconURL);
    };

    /** A voice with a look wears its face instead of whatever the address would draw, in a box of the same size. */
    const voice = {
      agentId,
      iconURL,
      motion: answer ? ('answer' as const) : undefined,
      branch,
      running: faceWorking,
      conversationId: faceConversationId,
    };
    const box = (art: React.ReactNode) => (
      <div className={className} style={containerStyle}>
        {art}
      </div>
    );

    if (imageError || !iconURL) {
      const numericSize =
        typeof containerStyle.width === 'number' ? containerStyle.width : undefined;
      return (
        <VoiceAvatar
          {...voice}
          frame={box}
          fallback={
            faceWorking ? (
              <RunningLoader />
            ) : (
              <div className="relative" style={{ ...containerStyle, margin: pxToRem(2) }}>
                <div className={className}>
                  <ProviderIcon provider={provider} size={numericSize} className="h-full w-full" />
                </div>
              </div>
            )
          }
        />
      );
    }

    const image = (
      <img
        src={iconURL}
        alt={altName ?? 'Icon'}
        style={imageStyle}
        className="object-cover"
        onError={handleImageError}
        loading="lazy"
        decoding="async"
        width={FALLBACK_ICON_PX}
        height={FALLBACK_ICON_PX}
      />
    );

    return (
      <VoiceAvatar {...voice} frame={box} fallback={box(faceWorking ? <RunningLoader /> : image)} />
    );
  },
);

URLIcon.displayName = 'URLIcon';
