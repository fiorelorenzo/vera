// A person's own agent as a voice to the host services (docs/develop/head/new-chat.md, "Agents of a person's own"). Its voice id is `own-<record id>` and its
// agent `agent_own_<record id>`; no voice of a tenant file has that shape. The head signs such a voice only for the person whose agent it is, so a service that
// reads one from a signed identity has no record to look up: it keeps what it keeps under that id, for that person, and gives the agent what the voice that
// lends it its tools mounts, never more than the person could do without it.
import { canUseVoice } from "./capabilities.mjs";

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
 * The voice that lends people's own agents its tools, skills and model, and by which what is priced or granted per voice is asked for them: the default,
 * else the first of the tenant file that no other voice delegates to. The agent sync writes their base from it.
 */
export function lendingVoice(tenant) {
  const voices = tenant?.voices ?? [];
  const delegated = new Set(voices.flatMap((voice) => voice.subagents?.childVoices ?? []));
  return voices.find((voice) => voice.softDefault) ?? voices.find((voice) => !delegated.has(voice.id)) ?? voices[0];
}

/** Whether `voiceId` is the first agent, the one that reaches everything its person does: the lending voice, whatever the file calls it. */
export const isFirstVoice = (tenant, voiceId) => voiceId !== undefined && lendingVoice(tenant)?.id === voiceId;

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
