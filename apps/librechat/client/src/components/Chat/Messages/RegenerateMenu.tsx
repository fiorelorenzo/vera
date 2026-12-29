import { useMemo } from 'react';
import * as Ariakit from '@ariakit/react';
import { Button } from '@librechat/client';
import { Check, ChevronDown } from 'lucide-react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { RegenerateChoice } from '~/common';
import {
  ProviderGlyph,
  groupLabelClasses,
  rowClasses,
} from '~/components/Chat/Input/ModelChoice/ModelChoiceParts';
import SpecIcon from '~/components/Chat/Menus/Endpoints/components/SpecIcon';
import { useModelGroups } from '~/components/Chat/Input/ModelChoice/useModelChoice';
import { baseRefOf } from '~/components/Chat/Input/ModelChoice/modelChoice';
import { useAgentsMapContext } from '~/Providers';
import { useGetEndpointsQuery } from '~/data-provider';
import { answerModelRef } from './answerModel';
import useVoiceSpecs from '~/hooks/Input/useVoiceSpecs';
import { cn, getSpecAgentAvatarURL } from '~/utils';
import { useLocalize } from '~/hooks';
import useIsPerson from '~/utils/person';

/**
 * The chevron beside Regenerate: `Rigenera con` lists the installation's voices by their marks and the models the person may
 * use by their logos, from the same lists as the header's voice picker and the composer's model chip. A pick regenerates this answer
 * once; the first answer stays beside the new one under the sibling switch. A bottom sheet under 768px. Drawn only when there is
 * something to choose: more than one voice, or any model.
 */
export default function RegenerateMenu({
  message,
  conversation,
  onRegenerate,
  isLast,
}: {
  message: TMessage;
  conversation: TConversation | null;
  onRegenerate: (choice: RegenerateChoice) => void;
  /** The row is the latest one: its toolbar stays visible rather than fading in with the row. */
  isLast: boolean;
}) {
  const localize = useLocalize();
  const endpoint = conversation?.endpointType ?? conversation?.endpoint;
  const agents = isAgentsEndpoint(endpoint);
  const voices = useVoiceSpecs();
  const { groups } = useModelGroups();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const agentsMap = useAgentsMapContext();
  const menu = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-start' });
  /* TENANT-ONLY: the turn of somebody only in a team is rebuilt by the head, which takes no other model for one answer. */
  const person = useIsPerson();

  const agentVoices = useMemo(
    () => voices.filter((spec) => spec.preset?.agent_id != null),
    [voices],
  );
  const offersVoices = agents && agentVoices.length > 1;
  const offersModels = agents && groups.length > 0;
  const modelRef = answerModelRef(message);
  const showAccountHeadings = groups.length > 1;

  if (person || (!offersVoices && !offersModels)) {
    return null;
  }

  return (
    <Ariakit.MenuProvider store={menu}>
      <Ariakit.MenuButton
        data-testid="regenerate-with-button"
        aria-label={localize('com_ui_regenerate_with')}
        render={
          <Button
            variant={isLast ? 'message-hover' : 'message-hover-reveal'}
            className="-ml-0.5 px-1"
          />
        }
      >
        <ChevronDown className="size-3.5" aria-hidden="true" />
      </Ariakit.MenuButton>
      <Ariakit.Menu
        aria-label={localize('com_ui_regenerate_with')}
        portal={true}
        gutter={8}
        unmountOnHide={true}
        backdrop={<div className="bg-surface-overlay/50 z-[139] md:hidden" />}
        wrapperProps={{
          className:
            'max-md:!fixed max-md:!w-full max-md:!inset-x-0 max-md:!bottom-0 max-md:!left-0 max-md:!top-auto max-md:![transform:none]',
        }}
        className={cn(
          'rounded-theme-menu-panel z-50 flex max-w-[min(320px,calc(100vw-2rem))] min-w-[240px] flex-col outline-none max-md:z-[140]',
          'border-border-light bg-presentation max-h-[var(--popover-available-height)] overflow-y-auto border p-1.5 shadow-lg',
          'max-md:max-h-[70dvh] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:p-3',
          'motion-safe:duration-theme-fast origin-bottom opacity-0 ease-out motion-safe:transition-[opacity,transform]',
          'data-[enter]:scale-100 data-[enter]:opacity-100',
          'scale-95 data-[leave]:scale-95 data-[leave]:opacity-0',
        )}
      >
        <div
          role="presentation"
          className="text-text-primary px-2.5 pt-1.5 pb-1 text-sm font-medium"
        >
          {localize('com_ui_regenerate_with')}
        </div>
        {offersVoices && (
          <Ariakit.MenuGroup className="flex flex-col" data-testid="regenerate-voices">
            <Ariakit.MenuGroupLabel className={groupLabelClasses}>
              {localize('com_ui_regenerate_voice')}
            </Ariakit.MenuGroupLabel>
            {agentVoices.map((spec) => {
              const agentId = spec.preset.agent_id as string;
              const current = agentId === message.model;
              return (
                <Ariakit.MenuItem
                  key={spec.name}
                  hideOnClick={true}
                  data-testid={`regenerate-voice-${agentId}`}
                  onClick={() =>
                    onRegenerate({
                      voice: { agentId, spec: spec.name, iconURL: spec.iconURL },
                    })
                  }
                  className={rowClasses(current)}
                >
                  <SpecIcon
                    currentSpec={spec}
                    endpointsConfig={endpointsConfig ?? {}}
                    agentAvatarURL={getSpecAgentAvatarURL(spec, agentsMap)}
                  />
                  <span className="text-text-primary min-w-0 flex-1 truncate text-left text-sm font-medium">
                    {spec.label}
                  </span>
                  {current && (
                    <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                  )}
                </Ariakit.MenuItem>
              );
            })}
          </Ariakit.MenuGroup>
        )}
        {offersModels && (
          <Ariakit.MenuGroup className="flex flex-col" data-testid="regenerate-models">
            <Ariakit.MenuGroupLabel className={groupLabelClasses}>
              {localize('com_ui_regenerate_model')}
            </Ariakit.MenuGroupLabel>
            {groups.map((group) => (
              <div key={group.id} role="presentation" className="flex flex-col">
                {showAccountHeadings && (
                  <div
                    role="presentation"
                    className="text-text-secondary px-2.5 pt-1.5 pb-0.5 text-xs"
                  >
                    {group.label}
                  </div>
                )}
                {group.models.map((model) => {
                  const current = modelRef != null && baseRefOf(model.ref) === baseRefOf(modelRef);
                  return (
                    <Ariakit.MenuItem
                      key={model.ref}
                      hideOnClick={true}
                      data-testid={`regenerate-model-${model.ref}`}
                      onClick={() => onRegenerate({ model: model.ref })}
                      className={rowClasses(current)}
                    >
                      <ProviderGlyph choice={model} />
                      <span className="text-text-primary min-w-0 flex-1 truncate text-left text-sm font-medium">
                        {model.label}
                      </span>
                      {current && (
                        <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                      )}
                    </Ariakit.MenuItem>
                  );
                })}
              </div>
            ))}
          </Ariakit.MenuGroup>
        )}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}
