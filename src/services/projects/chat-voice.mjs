// The voice a chat of a project is on, by which the background job over it is priced (`providers/person-jobs.mjs`).
import { readFileSync } from "node:fs";
import { ownVoiceOfAgent } from "../../tenant/own-voice.mjs";

/**
 * The voice of the agent `agentId`: its own for an agent of a person's own, else the one `agentsFile` (`agents.json`, voice id -> agent id,
 * written by the agent sync) records for it, or undefined.
 */
export function chatVoice(agentsFile, agentId) {
  const own = ownVoiceOfAgent(agentId);
  if (own) return own;
  try {
    return Object.entries(JSON.parse(readFileSync(agentsFile, "utf8"))).find(([, id]) => id === agentId)?.[0];
  } catch {
    return undefined;
  }
}
