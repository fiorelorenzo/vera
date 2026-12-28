/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * A chat of an agent the person deleted reads as it was, and in the composer's place says what the head would answer a new
 * turn, with a way to go on: a new chat with the first agent.
 */
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import { clearMessagesCache, getModelSpecPreset } from '~/utils';
import { firstSpec, ownVoiceOfChat } from '~/utils/ownAgents';
import { useGetStartupConfig } from '~/data-provider';
import { useChatContext } from '~/Providers';
import { useLocalize } from '~/hooks';

/** The voice of the own agent `conversation` is on where the config no longer lists it. */
function useMissingVoice(
  conversation: TConversation | null | undefined,
): [voice: string | undefined, specs: TModelSpec[]] {
  const { data: startupConfig } = useGetStartupConfig();
  const specs = startupConfig?.modelSpecs?.list ?? [];
  const voice = startupConfig?.ownAgents ? ownVoiceOfChat(conversation) : undefined;
  return [specs.some((spec) => spec.name === voice) ? undefined : voice, specs];
}

/** Whether the chat's agent is gone: its messages offer nothing that would run it again. */
export function useGoneAgent(conversation: TConversation | null | undefined): boolean {
  return useMissingVoice(conversation)[0] != null;
}

export default function GoneAgent({
  conversation,
  children,
}: {
  conversation: TConversation | null | undefined;
  /** The composer of any other chat. */
  children: ReactNode;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const { newConversation } = useChatContext();
  const [voice, specs] = useMissingVoice(conversation);
  const missing = voice != null;
  const [checked, setChecked] = useState<string>();

  /* An agent made in another tab is missing from a config read before it: it is read once more before saying it is gone. */
  useEffect(() => {
    if (voice == null || checked === voice) {
      return;
    }
    void client.invalidateQueries([QueryKeys.startupConfig]).then(() => setChecked(voice));
  }, [client, voice, checked]);

  if (!missing || checked !== voice) {
    return <>{children}</>;
  }
  const first = firstSpec(specs);
  return (
    <div
      role="status"
      data-testid="gone-agent"
      className="border-border-medium mx-auto mb-3 flex w-[calc(100%-1rem)] max-w-3xl flex-wrap items-center gap-3 rounded-xl border px-4 py-3 xl:max-w-4xl"
    >
      <p className="min-w-0 flex-1 basis-60 text-sm">{localize('com_error_own_agent_gone')}</p>
      {first ? (
        <Button
          type="button"
          className="min-h-11"
          onClick={() => {
            clearMessagesCache(client, conversation?.conversationId);
            void client.invalidateQueries([QueryKeys.messages]);
            newConversation({ preset: getModelSpecPreset(first) });
          }}
        >
          {localize('com_own_agents_new_chat_with', { name: first.label })}
        </Button>
      ) : null}
    </div>
  );
}
