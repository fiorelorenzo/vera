import React, { memo, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { pxToRem, ProviderIcon } from '@librechat/client';
import type { ProviderId } from 'librechat-data-provider';
import RunningLoader from '~/components/Endpoints/RunningLoader';
import { RootAvatar } from '~/components/Face';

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
    liveFace = false,
    faceConversationId,
    faceWorking = false,
  }: {
    iconURL: string;
    altName?: string | null;
    className?: string;
    containerStyle?: React.CSSProperties;
    imageStyle?: React.CSSProperties;
    provider?: ProviderId | null;
    /** The root voice's face, where this is its avatar, follows the conversation's activity instead of resting. */
    liveFace?: boolean;
    /** The conversation a live face stands for; unset, the open one. */
    faceConversationId?: string | null;
    /** The conversation is running: the live face wears the at-work expression. */
    faceWorking?: boolean;
  }) => {
    const [imageError, setImageError] = useState(false);

    const handleImageError = () => {
      setImageError(true);
    };

    if (liveFace && faceWorking && (imageError || !iconURL)) {
      return <RunningLoader />;
    }

    if (imageError || !iconURL) {
      const numericSize =
        typeof containerStyle.width === 'number' ? containerStyle.width : undefined;
      return (
        <div className="relative" style={{ ...containerStyle, margin: pxToRem(2) }}>
          <div className={className}>
            <ProviderIcon provider={provider} size={numericSize} className="h-full w-full" />
          </div>
          {imageError && iconURL && (
            <div
              className="bg-status-error-strong absolute inset-e-0 top-0 flex items-center justify-center rounded-full"
              style={{ width: pxToRem(14), height: pxToRem(14) }}
            >
              <AlertCircle className="text-text-on-status size-2.5" aria-hidden="true" />
            </div>
          )}
        </div>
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
      <div className={className} style={containerStyle}>
        <RootAvatar
          iconURL={iconURL}
          fallback={liveFace && faceWorking ? <RunningLoader /> : image}
          live={liveFace}
          conversationId={faceConversationId}
          working={faceWorking}
        />
      </div>
    );
  },
);

URLIcon.displayName = 'URLIcon';
