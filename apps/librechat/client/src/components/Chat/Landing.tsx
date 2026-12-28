import { useMemo, useCallback, useState, useEffect, useRef } from 'react';
import { MarkGlyph } from '~/components/Loading';
import type { ReactNode } from 'react';
import { HatGlasses } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';
import { BirthdayIcon, TooltipAnchor } from '@librechat/client';
import { useChatContext, useAgentsMapContext, useAssistantsMapContext } from '~/Providers';
import Description from '~/components/ui/Description';
import StillMissing from '~/components/Chat/StillMissing';
import TeamInvitations from '~/components/Teams/TeamInvitations';
import { useFirstChatGreeting } from '~/components/FirstMinutes/account';
import ConversationStarters from '~/components/Chat/Input/ConversationStarters';
import Initiative from '~/components/Chat/Initiative/Initiative';
import HeldMatters from '~/components/Chat/Initiative/HeldMatters';
import OpeningLine from '~/components/Chat/Initiative/OpeningLine';
import { useMatters, useOpenMatter } from '~/components/Chat/Initiative/matterRows';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { getIconEndpoint, getEntity, getModelSpec } from '~/utils';
import { useLocalize, useAuthContext, useGreeting } from '~/hooks';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import ConvoIcon from '~/components/Endpoints/ConvoIcon';
import { VoiceAvatar, useIsRootVoice, useVoiceLook } from '~/components/Face';

const containerClassName =
  'relative flex h-full items-center justify-center rounded-full bg-presentation text-text-primary';

function getTextSizeClass(text: string | undefined | null) {
  if (!text) {
    return 'text-xl sm:text-2xl';
  }

  if (text.length < 56) {
    return 'text-2xl sm:text-4xl';
  }

  if (text.length < 70) {
    return 'text-xl sm:text-2xl';
  }

  return 'text-lg sm:text-base';
}

export default function Landing({ centerFormOnLanding }: { centerFormOnLanding: boolean }) {
  const { conversation } = useChatContext();
  const agentsMap = useAgentsMapContext();
  const assistantMap = useAssistantsMapContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { user } = useAuthContext();
  const localize = useLocalize();
  const { isTemporary } = useChatSettings();

  const [textHasMultipleLines, setTextHasMultipleLines] = useState(false);
  const [lineCount, setLineCount] = useState(1);
  const textRef = useRef<HTMLParagraphElement>(null);

  const endpointType = useMemo(() => {
    let ep = conversation?.endpoint ?? '';
    if (ep === EModelEndpoint.azureOpenAI) {
      ep = EModelEndpoint.openAI;
    }
    return getIconEndpoint({
      endpointsConfig,
      iconURL: conversation?.iconURL,
      endpoint: ep,
    });
  }, [conversation?.endpoint, conversation?.iconURL, endpointsConfig]);

  const { entity, isAgent } = getEntity({
    endpoint: endpointType,
    agentsMap,
    assistantMap,
    agent_id: conversation?.agent_id,
    assistant_id: conversation?.assistant_id,
  });

  const modelSpec = useMemo(
    () => getModelSpec({ specName: conversation?.spec, startupConfig }),
    [conversation?.spec, startupConfig],
  );

  const brandedSpecLabel = modelSpec?.showOnLanding ? modelSpec.label : '';
  const name =
    isTemporary || startupConfig?.interface?.landingHeading === 'greeting'
      ? ''
      : (entity?.name ?? brandedSpecLabel);
  /** Who is speaking is not known yet (no config, the chat not set up, or the voices not answered for the voice it names): the heading
   *  holds its place instead of showing a greeting and then swapping it for the voice's name. */
  const identityPending =
    !isTemporary &&
    (startupConfig === undefined ||
      conversation == null ||
      (isAgent && conversation?.agent_id != null && agentsMap === undefined));

  const customWelcome =
    typeof startupConfig?.interface?.customWelcome === 'string'
      ? startupConfig.interface.customWelcome
      : undefined;

  const scheduledGreeting = useGreeting(user?.name);
  /** TENANT-ONLY: the first chat after the first minutes greets by the first name, with no supposed history. */
  const firstChatGreeting = useFirstChatGreeting();
  /** The voice's face, large above its greeting: it takes the icon's place where the voice has a look and this person sees it. */
  const voiceFace = useVoiceLook({ voiceId: conversation?.spec, agentId: conversation?.agent_id });
  const faceOnLanding = voiceFace != null && !isTemporary && !identityPending;

  /** A heading that wraps switches the block to a column, which gives the text its full width, so it fits on one line again; the row
   *  that follows wraps it again, and the page never stops moving. The wrap therefore only ever grows for a given text: it is cleared
   *  where the text or the window width changes (the effect below), never by a measurement of the layout it just caused. */
  const handleLineCountChange = useCallback((count: number) => {
    setTextHasMultipleLines((wrapped) => wrapped || count > 1);
    setLineCount((lines) => Math.max(lines, count));
  }, []);

  const getDynamicMargin = useMemo(() => {
    if (lineCount > 2) {
      return 'mb-10';
    }
    if (lineCount > 1) {
      return 'mb-6';
    }
    return textHasMultipleLines ? 'mb-4' : 'mb-0';
  }, [lineCount, textHasMultipleLines]);

  const resolvedWelcome =
    customWelcome != null && user?.name
      ? customWelcome.replace(/{{user.name}}/g, user.name)
      : customWelcome;

  /** What counts most now, in Vera's words, takes the greeting's place on her own new chat; with nothing to say she greets. */
  const matters = useMatters();
  const isRootVoice = useIsRootVoice(conversation?.agent_id);
  const ownLine = !isTemporary && isRootVoice ? matters?.line : null;
  const openingLine = ownLine?.text || null;
  /** The copy kept on this device knows there is a line and not its words: the heading holds its place. */
  const lineHeld = ownLine != null && matters?.held != null;
  useOpenMatter();
  /** A heading keeps a line under it in a temporary chat only. A voice's own description is not shown on the new chat screen. */
  const description = isTemporary ? localize('com_ui_temporary_description') : '';
  const greetingText = isTemporary
    ? localize('com_ui_temporary')
    : (resolvedWelcome ?? firstChatGreeting ?? scheduledGreeting);

  useEffect(() => {
    const element = textRef.current;
    if (!element) {
      return;
    }

    const measure = () => {
      const styles = getComputedStyle(element);
      const lineHeight = parseInt(styles.lineHeight, 10) || parseInt(styles.fontSize, 10) * 1.2;
      const lines = Math.round(element.offsetHeight / lineHeight);
      handleLineCountChange(lines);
    };

    const remeasure = () => {
      setTextHasMultipleLines(false);
      setLineCount(1);
      measure();
    };

    remeasure();
    window.addEventListener('resize', remeasure);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', remeasure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      window.removeEventListener('resize', remeasure);
      observer.disconnect();
    };
  }, [name, greetingText, isAgent, handleLineCountChange]);

  /** The mark beside the heading: the loader mark while the voice is unknown, the temporary-chat glyph, or the voice's own icon. */
  let icon: ReactNode;
  if (identityPending) {
    icon = (
      <div data-testid="landing-identity-pending" aria-hidden="true">
        <MarkGlyph className="text-text-primary size-10" />
      </div>
    );
  } else if (isTemporary) {
    icon = (
      <div className={containerClassName}>
        <HatGlasses className="text-text-primary h-2/3 w-2/3" aria-hidden="true" />
      </div>
    );
  } else {
    const voiceIcon = (
      <ConvoIcon
        agentsMap={agentsMap}
        assistantMap={assistantMap}
        conversation={conversation}
        endpointsConfig={endpointsConfig}
        containerClassName={containerClassName}
        context="landing"
        className="text-text-primary h-2/3 w-2/3"
        size={41}
      />
    );
    icon = faceOnLanding ? (
      <VoiceAvatar
        voiceId={conversation?.spec}
        agentId={conversation?.agent_id}
        fallback={voiceIcon}
        motion="home"
      />
    ) : (
      voiceIcon
    );
  }

  /** The heading: empty room while the voice is unknown, the voice's name, or the tenant's greeting. */
  let heading: ReactNode;
  if (identityPending || lineHeld) {
    heading = <div aria-hidden="true" className="h-9 w-28" />;
  } else if (openingLine != null) {
    heading = <OpeningLine key={openingLine} text={openingLine} />;
  } else if (name) {
    heading = (
      <div className="flex flex-col items-center gap-0 p-2">
        <p
          key={`greeting-${name}`}
          ref={textRef}
          className={`animate-fadeIn inline overflow-hidden ${getTextSizeClass(name)} text-text-primary font-medium`}
          style={{ textAlign: 'center', whiteSpace: 'normal', wordWrap: 'break-word' }}
        >
          {name}
        </p>
      </div>
    );
  } else {
    heading = (
      <p
        key={`greeting-${greetingText}${user?.name ? '-user' : ''}`}
        ref={textRef}
        className={`animate-fadeIn inline overflow-hidden ${getTextSizeClass(greetingText)} text-text-primary font-medium`}
        style={{ textAlign: 'center', whiteSpace: 'normal', wordWrap: 'break-word' }}
      >
        {greetingText}
      </p>
    );
  }

  /** The block is in the page's flow, above the composer, and never sized to nothing: mark, greeting and cards keep their own height, so
   *  a short window makes the page scroll (the column in `ChatView` owns the scrolling) instead of clipping the top. `pt-14` keeps the
   *  mark clear of the floating header. Where the composer is centred (`centerFormOnLanding`, from the `sm` width up) the block takes the
   *  free space above the group and the composer the free space below it, so the pair sits in the middle of a tall window and stacks from
   *  the top of a short one; otherwise the block fills the room above a composer that rests at the bottom. While rows wait
   *  (`data-initiative`) it starts from the top instead: centred on its height, one arriving would move the others, and on a phone the face is smaller. The
   *  size is a variable set on the block itself, so that no selector goes on after a `:has()` (`has-selectors.spec.ts`). */
  return (
    <div
      className={`flex w-full transform-gpu flex-col items-center pt-14 pb-4 transition-all duration-200 [--landing-face:--spacing(32)] has-[[data-initiative]]:mt-0 has-[[data-initiative]]:justify-start has-[[data-initiative]]:max-md:[--landing-face:--spacing(20)] max-sm:flex-1 max-sm:justify-center sm:[--landing-face:--spacing(40)] ${centerFormOnLanding ? 'sm:mt-auto' : 'flex-1 justify-center'} ${openingLine == null ? getDynamicMargin : 'mb-0'}`}
    >
      <div className="flex w-full max-w-3xl flex-col items-center gap-0 p-2 xl:max-w-4xl">
        <div
          className={`flex ${textHasMultipleLines || faceOnLanding || openingLine != null ? 'flex-col' : 'flex-col md:flex-row'} items-center justify-center gap-2`}
        >
          <div
            className={`relative ${faceOnLanding ? 'mb-2 size-(--landing-face)' : 'size-10'} justify-center ${textHasMultipleLines && !faceOnLanding ? 'mb-2' : ''}`}
          >
            {icon}
            {startupConfig?.showBirthdayIcon && (
              <TooltipAnchor
                className="absolute inset-e-2 bottom-[1.6875rem]"
                description={localize('com_ui_happy_birthday')}
                aria-label={localize('com_ui_happy_birthday')}
              >
                <BirthdayIcon />
              </TooltipAnchor>
            )}
          </div>
          {heading}
        </div>
        {description !== '' && (
          <Description
            description={description}
            className="animate-fadeIn text-text-secondary mt-4 max-w-md text-center text-sm font-normal"
          />
        )}
        {isTemporary ? null : <TeamInvitations className="mt-6 max-w-md" />}
        <StillMissing />
        {matters?.held ? <HeldMatters count={matters.held} /> : null}
        <Initiative fallback={<ConversationStarters />} />
      </div>
    </div>
  );
}
