/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The ids of a person's own agent: the record's id names its voice (`own-<id>`, the spec of the config) and its agent
 * document (`agent_own_<id>`).
 */
import type { TModelSpec } from 'librechat-data-provider';

const AGENT_PREFIX = 'agent_own_';

/** Whether the spec `name` is an agent the person made for themselves: theirs to start whatever the voice picker says. */
export const isOwnVoice = (name: string | null | undefined): boolean =>
  /^own-[0-9a-f]{24}$/.test(name ?? '');

export const ownVoiceId = (recordId: string): string => `own-${recordId}`;
export const ownAgentId = (recordId: string): string => `${AGENT_PREFIX}${recordId}`;
export const recordIdOfVoice = (voice: string): string => voice.slice('own-'.length);

/** The voice of the own agent a conversation is on, by its spec or else its agent; undefined for any other. */
export function ownVoiceOfChat(
  chat: { spec?: string | null; agent_id?: string | null } | null | undefined,
): string | undefined {
  const agentId = chat?.agent_id;
  if (agentId?.startsWith(AGENT_PREFIX)) {
    return ownVoiceId(agentId.slice(AGENT_PREFIX.length));
  }
  return isOwnVoice(chat?.spec) ? (chat?.spec as string) : undefined;
}

export const isOwnAgentId = (id: string | null | undefined): boolean =>
  id?.startsWith(AGENT_PREFIX) === true;

/** The first agent's spec: the one a new chat starts on. */
export const firstSpec = (specs: TModelSpec[]): TModelSpec | undefined =>
  specs.find((spec) => spec.softDefault === true) ??
  specs.find((spec) => spec.default === true) ??
  specs.find((spec) => !isOwnVoice(spec.name));

/** The first agent, then the person's own, then the others; the same list where they have none. */
export function ownFirst(specs: TModelSpec[]): TModelSpec[] {
  const own = specs.filter((spec) => isOwnVoice(spec.name));
  if (own.length === 0) {
    return specs;
  }
  const first = firstSpec(specs);
  const rest = specs.filter((spec) => spec !== first && !isOwnVoice(spec.name));
  return [...(first ? [first] : []), ...own, ...rest];
}

/** With the voice picker off, what may still be picked: the voice a new chat starts on, and the person's own. */
export function pickerOffSpecs(specs: TModelSpec[]): TModelSpec[] {
  const own = specs.filter((spec) => isOwnVoice(spec.name) && spec.showInMenu !== false);
  if (own.length === 0) {
    return [];
  }
  return ownFirst(specs.filter((spec) => spec.default === true || own.includes(spec)));
}
