import { useNavigate } from 'react-router-dom';
import { Repeat } from 'lucide-react';
import { Button } from '@librechat/client';
import { PermissionTypes, Permissions, isAgentsEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';
import { hidesFavorite } from '~/components/Nav/Favorites/voiceFavorites';
import { useSchedulesEnabled } from './useSchedulesEntry';

/**
 * Rendi ricorrente, on a person's own message (LOR-1081, 2026-12-01): opens Chat pianificate on a new schedule prefilled with the voice the chat was
 * with and the words of the message, to be named, timed and saved by the person. It saves nothing and spends nothing: a voice never creates a
 * schedule by itself, because the spend is the person's to choose. Shown only where the person may create schedules.
 *
 * With the voice picker off, a chat can have been with a voice the form's picker hides (the head refuses to save a schedule on it): the form then
 * opens on the start voice, the one the person has, so it saves (LOR-1145).
 */
export default function RecurringButton({
  text,
  conversation,
  isLast,
}: {
  text: string;
  conversation: Pick<TConversation, 'endpoint' | 'agent_id'> | null;
  isLast: boolean;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { data: startupConfig } = useGetStartupConfig();
  const enabled = useSchedulesEnabled(startupConfig?.interface ?? {});
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const prompt = text.trim();
  if (!enabled || !canCreate || prompt === '') {
    return null;
  }
  const chatAgentId = isAgentsEndpoint(conversation?.endpoint) ? conversation?.agent_id : undefined;
  const agentId =
    chatAgentId && hidesFavorite(startupConfig, { agentId: chatAgentId })
      ? startupConfig?.modelSpecs?.list.find((spec) => spec.default === true)?.preset?.agent_id
      : chatAgentId;
  return (
    <Button
      variant={isLast ? 'message-hover' : 'message-hover-reveal'}
      data-testid="make-recurring-button"
      className="!flex items-center gap-1.5 px-2 text-xs font-medium whitespace-nowrap"
      onClick={() =>
        navigate('/schedules', {
          state: { prefill: { prompt, ...(agentId ? { agent_id: agentId } : {}) } },
        })
      }
    >
      <Repeat className="size-3.5" aria-hidden="true" />
      {localize('com_ui_make_recurring')}
    </Button>
  );
}
