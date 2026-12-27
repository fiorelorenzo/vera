/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 */
import type { TModelSpec } from 'librechat-data-provider';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { getAgentAvatarUrl, getModelSpecIconURL, cn } from '~/utils';
import { VoiceAvatar } from '~/components/Face';
import { initialsOf } from '~/components/Logo';

/** An agent's face, or its picture, or its initials; decoration beside its name. */
export default function AgentFace({ spec, className }: { spec: TModelSpec; className: string }) {
  const agentsMap = useAgentsMapContext();
  const agent = spec.preset?.agent_id ? agentsMap?.[spec.preset.agent_id] : undefined;
  const url = getModelSpecIconURL(spec, getAgentAvatarUrl(agent) ?? undefined);
  const picture = /^(\/|https?:|data:|images\/|assets\/)/.test(url) ? (
    <img src={url} alt="" className="size-full object-cover" />
  ) : (
    <span className="bg-surface-tertiary text-text-secondary flex size-full items-center justify-center text-xs font-semibold">
      {initialsOf(spec.label)}
    </span>
  );
  return (
    <span
      aria-hidden="true"
      className={cn('flex shrink-0 overflow-hidden rounded-full', className)}
    >
      <VoiceAvatar voiceId={spec.name} fallback={picture} />
    </span>
  );
}
