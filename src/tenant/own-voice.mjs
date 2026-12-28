// A person's own agent as a voice to the host services (docs/develop/head/new-chat.md, "Agents of a person's own"). Its voice id is `own-<record id>` and its
// agent `agent_own_<record id>`; no voice of a tenant file has that shape. The head signs such a voice only for the person whose agent it is, so a service that
// reads one from a signed identity has no record to look up: it keeps what it keeps under that id, for that person, and gives the agent what the voice that
// lends it its tools mounts, never more than the person could do without it.
import { canUseVoice } from "./capabilities.mjs";

/** The agent of somebody who is only in a team (`outsiderAgent` in the head's `ownAgents.js`, which spells the same id): no voice of anybody's and no client's. */
export const OUTSIDER_AGENT_ID = "agent_outsider";

const OWN_VOICE = /^own-[0-9a-f]{24}$/;
/** An added conversation runs an agent under `<id>____<n>`. */
const OWN_AGENT = /^agent_own_([0-9a-f]{24})(?:____\d+)?$/;

export const isOwnVoice = (voiceId) => typeof voiceId === "string" && OWN_VOICE.test(voiceId);

/** The voice the agent `agentId` of a person's own is; undefined for any other agent. */
export function ownVoiceOfAgent(agentId) {
  const match = typeof agentId === "string" ? OWN_AGENT.exec(agentId) : null;
  return match ? `own-${match[1]}` : undefined;
}

/**
 * The first agent: the one marked default; with none marked, the one whose id is `chat` (the older way of marking it, which installations made
 * before the mark still rely on); else the first of the tenant file that no other voice delegates to. It lends people's own agents their tools,
 * skills and model (the agent sync writes their base from it), and by it what is priced or granted per voice is asked for them.
 */
export function lendingVoice(tenant) {
  const voices = tenant?.voices ?? [];
  const delegated = new Set(voices.flatMap((voice) => voice.subagents?.childVoices ?? []));
  return voices.find((voice) => voice.softDefault) ?? voices.find((voice) => voice.id === "chat") ?? voices.find((voice) => !delegated.has(voice.id)) ?? voices[0];
}

/**
 * The one agent that reaches every project and repository of its person, or undefined. An update must never widen what an agent reaches: an agent
 * called `chat` held this reach before the default counted, so it keeps it and no other default takes it, and an agent that works for a client
 * (`client:`) never has it. With no `chat`, it is the first agent.
 */
export function reachingVoice(tenant) {
  const holder = tenant?.voices?.find((voice) => voice.id === "chat") ?? lendingVoice(tenant);
  return holder && !holder.client ? holder : undefined;
}

export const reachesEveryProject = (tenant, voiceId) => voiceId !== undefined && reachingVoice(tenant)?.id === voiceId;

/**
 * The voice a call of `caller`'s (`{ email, voice }` of the signed identity) is made through, or why there is none. An installation voice is the tenant
 * file's, held by who may use it. An agent of the person's own is the lending voice under its own id: the same installation services, its own folder.
 * @returns {{ voice: object, own: boolean } | { refused: string }}
 */
export function callingVoice(tenant, caller) {
  if (isOwnVoice(caller.voice)) {
    const lender = lendingVoice(tenant);
    return lender ? { voice: { ...lender, id: caller.voice }, own: true } : { refused: "this installation has no agent an agent of your own could stand on" };
  }
  const voice = tenant?.voices?.find((entry) => entry.id === caller.voice);
  if (!voice) return { refused: "this agent is not one of the installation's" };
  if (!canUseVoice(tenant, caller.email, voice.id)) return { refused: "this person does not use this agent" };
  return { voice, own: false };
}
