import { useMemo } from 'react';
import { Constants, isAgentsEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { useGetAgentByIdQuery, useGetStartupConfig, useProjectQuery } from '~/data-provider';
import type { ModelChoice } from './modelChoice';
import {
  findChoice,
  groupsOf,
  labelForRef,
  missingPlan,
  answeringModel,
  selectedRefOf,
  resolveModelInUse,
} from './modelChoice';

const fallbackOf = (
  choices: ModelChoice[],
  projectRef: string | null,
  voice: { label: string } | null,
) => {
  if (projectRef != null) {
    return { source: 'project' as const, label: labelForRef(choices, projectRef) };
  }
  return voice ? { source: 'voice' as const, label: voice.label } : null;
};

/**
 * The groups the person may pick from, as the picker draws them: one per account, plan or key, with the models the server found the
 * person may use on it. `choices` is every listed model of every group, so a model in use is named whichever group holds it.
 */
export function useModelGroups() {
  const { data: startupConfig } = useGetStartupConfig();
  const modelChoices = startupConfig?.modelChoices;
  const groups = useMemo(() => groupsOf(modelChoices), [modelChoices]);
  const choices = useMemo(() => groups.flatMap((group) => group.models), [groups]);
  return { choices, groups, rawGroups: modelChoices };
}

/**
 * What the model chip needs: the providers the person may pick from, the model in use for this
 * conversation and where it comes from, and what clearing the conversation's choice would fall back to.
 * `available` is false when the person may pick only the voice's own model, when the conversation is not an
 * agent's, or while the agent has not loaded. `needsPlan` names the plan when the model in use is a plan's and no account the person
 * may use holds it: the chip then says so in words. `selectedRef` is the one row to mark.
 */
export default function useModelChoice(conversation: TConversation | null | undefined) {
  const endpoint = conversation?.endpointType ?? conversation?.endpoint;
  const agentId = isAgentsEndpoint(endpoint) ? conversation?.agent_id : undefined;
  const { data: agent } = useGetAgentByIdQuery(agentId, undefined, { localize: false });
  const { data: project } = useProjectQuery(conversation?.chatProjectId ?? null);
  const { choices, groups, rawGroups } = useModelGroups();
  const { data: startupConfig } = useGetStartupConfig();
  const labels = startupConfig?.modelLabels;
  const resolved = agentId ? startupConfig?.voiceModels?.[agentId] : undefined;
  /* The model the person chose for this voice goes before the one Vera picked for the chat. */
  const chosen = agentId ? startupConfig?.chosenVoiceModels?.[agentId] : undefined;
  /* The model Vera picked for this chat; a chat not yet saved has none, whatever its state carries over. */
  const auto = conversation?.autoModel;
  const kept =
    chosen ??
    (conversation?.conversationId != null &&
    conversation.conversationId !== Constants.NEW_CONVO &&
    auto?.agent_id === agentId
      ? auto?.ref
      : undefined);

  return useMemo(() => {
    const voice = agentId ? answeringModel({ choices, agent, labels, kept, resolved }) : null;
    const conversationRef = conversation?.modelOverride ?? null;
    const projectRef = project?.modelOverride ?? null;
    const inUse = resolveModelInUse({ choices, conversationRef, projectRef, voice });
    const needsPlan =
      inUse == null
        ? null
        : missingPlan({
            groups: rawGroups,
            choices,
            ref: inUse.ref,
            agent: inUse.source === 'voice' ? agent : null,
          });
    return {
      available: (groups.length > 0 || needsPlan != null) && agentId != null && inUse != null,
      groups,
      inUse,
      /** The row to mark as selected (see `selectedRefOf`), and the choice the chip's mark is drawn from. */
      selectedRef: selectedRefOf(choices, inUse?.ref),
      current: findChoice(choices, inUse?.ref),
      needsPlan,
      hasOverride: conversationRef != null,
      /** What clearing the conversation's choice returns to: the project's model when it has one, else the voice's. */
      fallback: fallbackOf(choices, projectRef, voice),
    };
  }, [
    agent,
    agentId,
    choices,
    conversation?.modelOverride,
    groups,
    kept,
    labels,
    project?.modelOverride,
    rawGroups,
    resolved,
  ]);
}
