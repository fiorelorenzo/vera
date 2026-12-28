/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The ids of an agent of a person's own: `agent_own_<record id>` is the agent, `own-<record id>` the voice it is. No tenant
 * voice has that shape. The host services read the same shapes (`src/tenant/own-voice.mjs`). No dependency: the identity
 * signer, the access rules and the listings all read it.
 */
const OWN_VOICE = /^own-[0-9a-f]{24}$/;
/** An added conversation runs an agent under `<id>____<n>`. */
const OWN_AGENT = /^agent_own_([0-9a-f]{24})(?:____\d+)?$/;

const isOwnVoice = (voiceId) => OWN_VOICE.test(String(voiceId));

/** The voice the agent `agentId` of a person's own is; undefined for any other agent. */
function ownVoiceOfAgent(agentId) {
  const match = OWN_AGENT.exec(String(agentId));
  return match ? `own-${match[1]}` : undefined;
}

/** What stands for the name of an own agent wherever its document is not the reader's to see. */
const PERSONAL_AGENT = { en: 'A personal agent', it: 'Un agente personale' };

/** The id the agent `agentId` is stored under: an own agent's without an added conversation's suffix, any other as it is. */
function storedAgentId(agentId) {
  const match = OWN_AGENT.exec(String(agentId));
  return match ? `agent_own_${match[1]}` : agentId;
}

/**
 * What to call the agent `agentId` in a listing, from `names` (by stored id), which holds what the reader may see: an own
 * agent that is not there is another person's, or gone, and is named to nobody. Null for any other agent that is not there.
 * @param {Map<string, string>} names
 * @param {string} agentId
 * @param {'en' | 'it'} language
 * @returns {string | null}
 */
const agentLabel = (names, agentId, language) =>
  names.get(storedAgentId(agentId)) ?? (ownVoiceOfAgent(agentId) ? PERSONAL_AGENT[language] : null);

module.exports = { isOwnVoice, ownVoiceOfAgent, storedAgentId, agentLabel };
